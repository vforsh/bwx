import { bwEncode } from "../bw/encoding.ts";
import { BwItemType } from "../bw/types.ts";
import {
	usedCardOnlyFlags,
	type CardOptionInputs,
	type CardRemovalInputs,
} from "./card-options.ts";
import { CliError, ExitCode } from "./errors.ts";
import { emitData, emitSuccess } from "./io.ts";
import type { StdinReader } from "./input.ts";
import { typeOnlyTextInputFlags, type ItemTextInputs } from "./text-input-families.ts";
import type { GlobalOptions } from "./types.ts";
import { redactGeneratedPassword } from "./commands/generate.ts";

/** Everything `create` and `edit` accept that only one item type can store. */
export interface TypedWriteInputs
	extends ItemTextInputs,
		CardOptionInputs,
		CardRemovalInputs {
	username?: string;
	uri: string[];
	rmTotp?: boolean;
}

/**
 * `buildNewItem` and `patchItem` write only the object the item type has —
 * `login` for a login, `card` for a card — so any other type's values would be
 * dropped on the floor. Accepting them silently means a caller can "store" a
 * credential, get exit 0, and end up with an item that never held it.
 *
 * `requirement` finishes the message: what the flags need, and why this item
 * does not have it.
 */
export function assertFlagsFitType(
	inputs: TypedWriteInputs,
	actual: number,
	requirement: (needed: BwItemType) => string,
): void {
	const login = [
		...(inputs.username ? ["--username"] : []),
		...typeOnlyTextInputFlags("login")
			.filter(([key]) => Boolean(inputs[key]))
			.map(([, flag]) => flag),
		...(inputs.rmTotp ? ["--rm-totp"] : []),
		...(inputs.uri.length > 0 ? ["--uri"] : []),
	];

	const required: Array<[BwItemType, string[]]> = [
		[BwItemType.Login, login],
		[BwItemType.Card, usedCardOnlyFlags(inputs)],
	];

	for (const [needed, used] of required) {
		if (needed === actual || used.length === 0) continue;
		throw new CliError(
			`${used.join(", ")} ${used.length > 1 ? "need" : "needs"} ${requirement(needed)}.`,
			ExitCode.BadArgs,
		);
	}
}

/**
 * `--from-json`: the whole item, encoded for `bw`. Checked here so malformed
 * input fails with a clear message instead of an opaque one from `bw`.
 */
export async function readJsonItem(stdin: StdinReader): Promise<string> {
	const text = await stdin.read();
	if (!text) {
		throw new CliError("No JSON provided on stdin", ExitCode.BadArgs);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new CliError("Invalid JSON on stdin", ExitCode.BadArgs);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new CliError("JSON on stdin must be an item object", ExitCode.BadArgs);
	}
	return bwEncode(text);
}

/** What `create` and `edit` print once `bw` has written the item. */
export function emitWriteResult(
	bwOutput: string,
	verb: "Created" | "Updated",
	generated: boolean,
	opts: GlobalOptions,
): void {
	const item = JSON.parse(bwOutput) as Record<string, unknown>;
	if (opts.json) {
		emitData(redactGeneratedPassword(item, generated), opts);
	} else if (opts.plain) {
		emitData(item.id, opts);
	} else {
		const note = generated ? " — password generated (not printed)" : "";
		emitSuccess(`${verb} "${String(item.name)}" (${String(item.id)})${note}`, opts);
	}
}
