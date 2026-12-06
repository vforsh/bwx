import { CliError, ExitCode } from "../cli/errors.ts";
import type { GlobalOptions } from "../cli/types.ts";
import { isCardField, readCardValue, CARD_FIELDS } from "./cards.ts";
import { getItem, withItemLookupHelp } from "./lookup.ts";
import { runBwOrThrow } from "./runner.ts";
import { withSafeVaultErrors } from "./safe-errors.ts";
import { withSession } from "./session.ts";
import {
	DEFAULT_PERIOD,
	generateTotp,
	parseTotpSecret,
	secondsRemaining,
	TotpUnsupportedError,
	type TotpCode,
} from "./totp.ts";
import {
	BwItemType, customFieldTypeLabel, itemTypeLabel, type BwItem,
} from "./types.ts";

/** Fields `bw get` resolves natively; anything else is a card or custom field. */
export const BUILTIN_FIELDS = [
	"password",
	"username",
	"totp",
	"notes",
	"uri",
	"item",
] as const;

function isBuiltinField(field: string): boolean {
	return (BUILTIN_FIELDS as readonly string[]).includes(field);
}

/** True when `field` should be read as the item's TOTP rather than a custom field. */
function isTotpField(field: string, options?: ReadFieldOptions): boolean {
	return field === "totp" && !options?.customOnly;
}

export interface ReadFieldOptions {
	/** Reference reads require an exact ID and never print raw vault diagnostics. */
	exactItemId?: boolean;
	/** Position plus name identifies a custom field, including duplicate names. */
	customIndex?: number;
	/**
	 * Always resolve `field` as a custom field name, so an item whose custom
	 * field is called e.g. `password` is still reachable.
	 */
	customOnly?: boolean;
	/**
	 * Return the value exactly as stored rather than trimmed. Only `bwx get --raw`
	 * asks for this; every other caller compares or parses the value, where
	 * surrounding whitespace is framing rather than content. Custom and card
	 * fields are read out of the item JSON and are verbatim either way — this
	 * reaches the fields `bw get <field>` prints on stdout.
	 */
	verbatim?: boolean;
}

/**
 * Raised when the item was found but the requested field was not. Distinct from
 * a missing *item* so the "did you mean this item?" suggestions below never fire
 * on an error that already names the fields that do exist.
 */
class FieldMissingError extends CliError {}

/** One `(field, item)` pair to resolve — see {@link readFields}. */
export interface FieldRequest {
	field: string;
	item: string;
	options?: ReadFieldOptions;
}

/**
 * Reads one field from a vault item and returns it verbatim (`item` yields the
 * item JSON), leaving the caller to decide whether the value is printed at all.
 */
export async function readItemField(
	field: string,
	item: string,
	opts: GlobalOptions,
	options?: ReadFieldOptions,
): Promise<string> {
	if (options?.exactItemId) {
		return withSafeVaultErrors("Could not read field reference", async () => {
			const values = await resolveFields([{ field, item, options }], opts);
			const value = values[0]!;
			if (options.verbatim || options.customOnly || isCardField(field)) return value;
			const trimmed = value.trim();
			if (!trimmed) throw new FieldMissingError("Field has no value", ExitCode.NotFound);
			return trimmed;
		});
	}
	return withLookupHelp(item, opts, async () => {
		if (isTotpField(field, options)) {
			const nextCode = resolveTotpSource(await fetchItem(item, opts), item, opts);
			return (await nextCode()).code;
		}

		if (options?.customOnly) return readCustomField(field, item, opts);

		// `bw get` has no card fields, so they are read from the item itself —
		// which also settles whether this item is a card at all.
		if (isCardField(field)) {
			return extractField(await fetchItem(item, opts), field, options);
		}

		return isBuiltinField(field)
			? readBuiltinField(field, item, opts, options?.verbatim)
			: readCustomField(field, item, opts);
	});
}

export interface ReadTotpOptions {
	exactItemId?: boolean;
	/**
	 * Wait for the next window when the code has fewer than this many seconds
	 * left, rather than handing back one that expires on the way to the prompt.
	 */
	minSecondsRemaining?: number;
	/** Notified with the seconds about to be spent waiting, for progress output. */
	onWait?: (seconds: number) => void;
}

/**
 * Reads a TOTP with the time it has left. A code handed over with three seconds
 * on it is usually dead before it is pasted, so callers get the remainder to
 * decide for themselves — or set `minSecondsRemaining` and have the wait handled
 * here, where the secret is still in hand and a fresh code is free.
 */
export async function readTotp(
	item: string,
	opts: GlobalOptions,
	options?: ReadTotpOptions,
): Promise<TotpCode> {
	const read = async () => {
		const fetched = await fetchItem(item, opts, options?.exactItemId);
		const nextCode = resolveTotpSource(fetched, item, opts);
		return awaitUsableWindow(nextCode, options);
	};
	return withFieldLookup(item, opts, options?.exactItemId, read);
}

/** The stored secret itself, for moving a seed back out to another authenticator. */
export async function readTotpSecret(
	item: string,
	opts: GlobalOptions,
	exactItemId = false,
): Promise<string> {
	const read = async () => {
		const fetched = await fetchItem(item, opts, exactItemId);
		return requireStoredTotp(fetched);
	};
	return withFieldLookup(item, opts, exactItemId, read);
}

function requireStoredTotp(item: BwItem): string {
	const stored = item.login?.totp;
	if (!stored) {
		throw new FieldMissingError(
			`No totp found for item: ${item.name}`,
			ExitCode.NotFound,
		);
	}
	return stored;
}

/**
 * Produces a code for the current window. Callable rather than a single resolved
 * value so waiting out a nearly-dead window is cheap: the local path just runs
 * the HMAC again over the secret it captured.
 */
type TotpSource = () => Promise<TotpCode>;

/**
 * Decides how this item's codes are computed: locally from the secret already in
 * hand, or by `bw get totp` for the shapes this codebase will not compute itself
 * (see `totp.ts`). The fallback costs a spawn per code, which is the correct
 * trade against emitting a confidently wrong six digits.
 */
function resolveTotpSource(
	fetched: BwItem,
	item: string,
	opts: GlobalOptions,
): TotpSource {
	const stored = requireStoredTotp(fetched);

	try {
		const config = parseTotpSecret(stored);
		return async () => generateTotp(config);
	} catch (err) {
		if (!(err instanceof TotpUnsupportedError)) throw err;
	}

	return async () => ({
		code: await readBuiltinField("totp", item, opts),
		period: DEFAULT_PERIOD,
		secondsRemaining: secondsRemaining(DEFAULT_PERIOD),
	});
}

/**
 * Sleeps out a window with too little left, then asks the source for the next
 * code. Only the `bw` fallback pays a second spawn for that; the local path
 * recomputes from the secret it holds, so the returned code has a full window
 * rather than one already spent on a second vault round-trip.
 */
async function awaitUsableWindow(
	nextCode: TotpSource,
	options?: ReadTotpOptions,
): Promise<TotpCode> {
	const code = await nextCode();

	const minimum = options?.minSecondsRemaining;
	if (minimum === undefined || code.secondsRemaining >= minimum) return code;

	options?.onWait?.(code.secondsRemaining);
	// The extra beat lands just past the boundary rather than exactly on it.
	await Bun.sleep(code.secondsRemaining * 1000 + 250);
	return nextCode();
}

/**
 * Resolves many fields at once, paying a single `bw get item` per distinct item
 * rather than one `bw` spawn per field. Each spawn costs ~2.5s, so a caller
 * pulling a username and password from one item halves its own runtime. `totp`
 * joins that batch too, since the code is computed from the secret the fetch
 * already returned.
 *
 * Returns values positionally aligned with `requests`.
 */
export async function readFields(
	requests: FieldRequest[],
	opts: GlobalOptions,
): Promise<string[]> {
	const read = () => resolveFields(requests, opts);
	return requests.some((request) => request.options?.exactItemId)
		? withSafeVaultErrors("Could not read field reference", read)
		: read();
}

async function resolveFields(
	requests: FieldRequest[],
	opts: GlobalOptions,
): Promise<string[]> {
	const values = new Array<string>(requests.length);
	const byItem = new Map<string, number[]>();

	for (const [index, request] of requests.entries()) {
		const bucket = byItem.get(request.item);
		if (bucket) bucket.push(index);
		else byItem.set(request.item, [index]);
	}

	for (const [item, indexes] of byItem) {
		// A single `bw` process at a time: each read may trigger an unlock, and
		// concurrent unlocks would race over the cached session.
		const exact = indexes.some((index) => requests[index]!.options?.exactItemId);
		const fetched = exact
			? await fetchItem(item, opts, true)
			: await withLookupHelp(item, opts, () => fetchItem(item, opts));

		for (const index of indexes) {
			const request = requests[index]!;

			if (isTotpField(request.field, request.options)) {
				const nextCode = resolveTotpSource(fetched, item, opts);
				const code = exact
					? await nextCode()
					: await withLookupHelp(item, opts, nextCode);
				values[index] = code.code;
			} else {
				values[index] = extractField(fetched, request.field, request.options);
			}
		}
	}

	return values;
}

/** Exact references suppress raw diagnostics; named lookups retain suggestions. */
function withFieldLookup<T>(
	item: string,
	opts: GlobalOptions,
	exactItemId: boolean | undefined,
	read: () => Promise<T>,
): Promise<T> {
	if (exactItemId) return withSafeVaultErrors("Could not read field reference", read);
	return withLookupHelp(item, opts, read);
}

function withLookupHelp<T>(
	item: string,
	opts: GlobalOptions,
	fn: () => Promise<T>,
): Promise<T> {
	return withItemLookupHelp(item, opts, fn, {
		usage: "bwx get <field> <id>",
		// A missing field on a found item is not a lookup miss.
		passthrough: (err) => err instanceof FieldMissingError,
	});
}

async function fetchItem(
	item: string,
	opts: GlobalOptions,
	exactItemId = false,
): Promise<BwItem> {
	const fetched = await withSession(opts, () => getItem(item));
	if (exactItemId && fetched.id.toLowerCase() !== item.toLowerCase()) {
		throw new CliError("Vault returned a different item ID", ExitCode.BwError);
	}
	return fetched;
}

/** Mirrors what `bw get <field>` would have returned for an already-fetched item. */
function extractField(
	item: BwItem,
	field: string,
	options?: ReadFieldOptions,
): string {
	if (options?.customIndex !== undefined) {
		return pickReferencedCustomField(item, options.customIndex, field);
	}
	if (options?.customOnly) return pickCustomField(item, field);

	// A card field only means the card object on a card item. On anything else
	// `number` or `code` is just a custom field name, and stealing it here would
	// break lookups that worked before cards were understood at all — so the
	// name is resolved as one, and the miss says what the item actually is.
	if (isCardField(field)) {
		if (options?.exactItemId && item.type !== BwItemType.Card) {
			throw new FieldMissingError("No built-in card field on this item", ExitCode.NotFound);
		}
		return item.type === BwItemType.Card
			? extractCardField(item, field)
			: pickCustomField(item, field, cardFieldHint(item, field));
	}

	if (!isBuiltinField(field)) {
		return pickCustomField(item, field);
	}

	if (field === "item") return JSON.stringify(item);

	// Named exhaustively rather than defaulted: a chain ending in `password`
	// would hand back the password for any field it failed to recognize.
	let value: string | null | undefined;
	switch (field) {
		case "notes":
			value = item.notes;
			break;
		case "uri":
			value = item.login?.uris?.[0]?.uri ?? null;
			break;
		case "username":
			value = item.login?.username ?? null;
			break;
		case "password":
			value = item.login?.password ?? null;
			break;
		default:
			throw new FieldMissingError(
				`Field "${field}" cannot be read from a fetched item`,
				ExitCode.NotFound,
			);
	}

	if (!value) {
		throw new FieldMissingError(
			`No ${field} found for item: ${item.name}`,
			ExitCode.NotFound,
		);
	}

	return value;
}

async function readBuiltinField(
	field: string,
	item: string,
	opts: GlobalOptions,
	verbatim = false,
): Promise<string> {
	const result = await withSession(opts, () =>
		runBwOrThrow(["get", field, item], { verbatim }),
	);

	if (!result) {
		throw new FieldMissingError(
			`No ${field} found for item: ${item}`,
			ExitCode.NotFound,
		);
	}

	return result;
}

async function readCustomField(
	fieldName: string,
	item: string,
	opts: GlobalOptions,
): Promise<string> {
	return pickCustomField(await fetchItem(item, opts), fieldName);
}

function extractCardField(item: BwItem, field: string): string {
	const value = item.card ? readCardValue(item.card, field) : null;
	if (!value) {
		throw new FieldMissingError(
			`No ${field} found for item: ${item.name}`,
			ExitCode.NotFound,
		);
	}

	return value;
}

/** Why a card field found nothing on an item that is not a card. */
function cardFieldHint(item: BwItem, field: string): string {
	return `Note: "${field}" reads a card field on card items, but "${item.name}" is a ${itemTypeLabel(item.type)} item. Card fields: ${CARD_FIELDS.join(", ")}.`;
}

/** `hint` is appended to a miss, for a name that could have meant something else. */
function pickCustomField(item: BwItem, fieldName: string, hint?: string): string {
	const fields = item.fields ?? [];
	const match = fields.find((f) => f.name === fieldName);

	if (!match) {
		const available = fields.map((f) => f.name).join(", ");
		const miss = available
			? `Field "${fieldName}" not found. Available: ${available}`
			: `Field "${fieldName}" not found (item has no custom fields)`;
		throw new FieldMissingError(
			hint ? `${miss}\n\n${hint}` : miss,
			ExitCode.NotFound,
		);
	}

	return match.value ?? "";
}

/** Position plus name guards a custom reference against moved or removed fields. */
function pickReferencedCustomField(item: BwItem, index: number, name: string): string {
	const field = item.fields?.[index];
	if (!field || field.name !== name || customFieldTypeLabel(field.type) === undefined) {
		throw new CliError("Custom field reference changed; discover fields again", ExitCode.BadArgs);
	}
	return field.value ?? "";
}
