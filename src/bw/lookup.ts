import pc from "picocolors";
import { CliError, ExitCode } from "../cli/errors.ts";
import type { GlobalOptions } from "../cli/types.ts";
import { summarizeItem, type ItemSummary } from "./items.ts";
import { runBwOrThrow } from "./runner.ts";
import { withSession } from "./session.ts";
import { BwItemSchema, type BwItem } from "./types.ts";

/**
 * `bw get item`, checked against the item shape so callers work with a typed
 * item instead of whatever `JSON.parse` produced. Runs on the session already in
 * place — call it inside {@link withSession}.
 */
export async function getItem(ref: string): Promise<BwItem> {
	const json = await runBwOrThrow(["get", "item", ref]);
	const parsed = BwItemSchema.safeParse(JSON.parse(json));
	if (!parsed.success) {
		throw new CliError(`bw returned an unexpected item shape for "${ref}"`, ExitCode.BwError);
	}
	return parsed.data;
}

export interface LookupHelpOptions {
	/** The command to retry with an ID, shown when a name matches several items. */
	usage: string;
	/** Errors from `fn` that are not about finding the item, rethrown untouched. */
	passthrough?: (err: unknown) => boolean;
}

/**
 * Resolves a name or ID to one item in its own session, naming the candidates
 * when the name matches none or several.
 */
export function fetchItem(
	ref: string,
	opts: GlobalOptions,
	options: LookupHelpOptions,
): Promise<BwItem> {
	return withItemLookupHelp(ref, opts, () => withSession(opts, () => getItem(ref)), options);
}

/**
 * Turns bw's bare "Not found." and "More than one result" into errors that name
 * the candidates, so a caller can correct itself without a round of guessing.
 */
export async function withItemLookupHelp<T>(
	item: string,
	opts: GlobalOptions,
	fn: () => Promise<T>,
	options: LookupHelpOptions,
): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (options.passthrough?.(err)) throw err;

		if (err instanceof CliError && /more than one result/i.test(err.message)) {
			throw new CliError(
				formatAmbiguous(item, await findMatches(item), opts, options.usage),
				ExitCode.BadArgs,
			);
		}

		if (err instanceof CliError && err.exitCode === ExitCode.NotFound) {
			throw new CliError(
				formatNotFound(item, await findSimilar(item), opts),
				ExitCode.NotFound,
			);
		}

		throw err;
	}
}

async function findMatches(query: string): Promise<ItemSummary[]> {
	try {
		const json = await runBwOrThrow(["list", "items", "--search", query]);
		const items: Array<Record<string, unknown>> = JSON.parse(json);
		return items.map(summarizeItem);
	} catch {
		return [];
	}
}

/**
 * Looks for what the caller probably meant. bw's own search already came back
 * empty, so this pulls the item list once and scores it locally: one `bw` spawn
 * on the error path, and matching that survives typos and extra words the way
 * repeated `--search` calls do not.
 */
async function findSimilar(query: string): Promise<ItemSummary[]> {
	let summaries: ItemSummary[];
	try {
		const json = await runBwOrThrow(["list", "items"]);
		const items: Array<Record<string, unknown>> = JSON.parse(json);
		summaries = items.map(summarizeItem);
	} catch {
		return [];
	}

	return rankSimilar(query, summaries);
}

/** Pure so the suggestion quality is testable without a vault. */
export function rankSimilar(
	query: string,
	items: ItemSummary[],
	max = MAX_SUGGESTIONS,
): ItemSummary[] {
	const tokens = tokenize(query);
	if (tokens.length === 0) return [];

	const scored = items
		.map((item) => ({ item, score: scoreMatch(tokens, item) }))
		.filter((entry) => entry.score > 0)
		.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));

	return scored.slice(0, max).map((entry) => entry.item);
}

/**
 * Length gates on the fuzzier rules keep short words from matching by accident —
 * without them "not" pulls in every item containing "evernote", and a suggestion
 * list full of noise is worse than none.
 */
function scoreMatch(tokens: string[], item: ItemSummary): number {
	const haystack = `${item.name} ${item.username ?? ""}`.toLowerCase();
	const itemTokens = tokenize(haystack);

	let score = 0;
	for (const token of tokens) {
		if (itemTokens.includes(token)) score += 3;
		else if (token.length >= 4 && haystack.includes(token)) score += 2;
		else if (
			token.length >= 3 &&
			itemTokens.some((other) => other.startsWith(token))
		) {
			score += 1;
		}
	}

	return score;
}

function tokenize(value: string): string[] {
	return value
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((token) => token.length >= 2);
}

const MAX_SUGGESTIONS = 5;

function formatNotFound(
	query: string,
	matches: ItemSummary[],
	opts: GlobalOptions,
): string {
	if (matches.length === 0) {
		return `No item matching "${query}". Run 'bwx search <query>' to find it.`;
	}

	if (opts.json) {
		return `No item matching "${query}". Did you mean: ${JSON.stringify(matches)}`;
	}

	return [
		`No item matching "${query}". Did you mean:\n`,
		...matches.map(formatCandidate),
	].join("\n");
}

function formatAmbiguous(
	query: string,
	matches: ItemSummary[],
	opts: GlobalOptions,
	usage: string,
): string {
	if (matches.length === 0) {
		return `Multiple items match "${query}". Use a specific ID instead.`;
	}

	if (opts.json) {
		return `Multiple items match "${query}": ${JSON.stringify(matches)}`;
	}

	return [
		`Multiple items match "${query}":\n`,
		...matches.map(formatCandidate),
		`\nUse a specific ID: ${pc.dim(usage)}`,
	].join("\n");
}

function formatCandidate(match: ItemSummary): string {
	const user = match.username ? ` (${match.username})` : "";
	return `  ${pc.dim(match.id)}  ${pc.cyan(match.type)}  ${match.name}${pc.dim(user)}`;
}
