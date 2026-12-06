import { parseFieldFlag, type ParsedField } from "../bw/encoding.ts";
import { normalizeTotpInput } from "../bw/totp.ts";
import { normalizeCardNumber, normalizeCvv } from "../bw/card-input.ts";
import { CliError, ExitCode } from "./errors.ts";
import {
	CARD_NUMBER_FAMILY,
	CVV_FAMILY,
	flagName,
	ITEM_TEXT_FAMILIES,
	NOTES_FAMILY,
	PASSWORD_FAMILY,
	sourceFlagNames,
	TOTP_FAMILY,
	type ItemTextInputs,
	type TextInputFamily,
} from "./text-input-families.ts";

export function collect(val: string, prev: string[]): string[] {
	prev.push(val);
	return prev;
}

/** Reads a single line from stdin, for the few interactive prompts bwx has. */
export async function readLine(): Promise<string> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of Bun.stdin.stream()) {
		chunks.push(chunk);
		const text = Buffer.concat(chunks).toString();
		if (text.includes("\n")) return text.split("\n")[0]!.trim();
	}
	return Buffer.concat(chunks).toString().trim();
}

/**
 * Lazily reads stdin once. Commands validate that only one explicit stdin source
 * is selected, but caching also keeps implicit legacy stdin reads predictable.
 */
export class StdinReader {
	private textPromise: Promise<string> | null = null;

	read(): Promise<string> {
		this.textPromise ??= readStdinText();
		return this.textPromise;
	}
}

export interface TextSource {
	label: string;
	inline?: string;
	stdin?: boolean;
	file?: string;
	env?: string;
	/** Produces the value instead of reading it — see `--password-generate`. */
	generate?: () => Promise<string>;
	flagNames: string[];
	allowEmpty?: boolean;
}

export interface FieldSources {
	inline: string[];
	file: string[];
	env: string[];
	fileFlag: string;
	envFlag: string;
	stdin: StdinReader;
}

export interface ResolvedItemTextInputs {
	notes?: string;
	password?: string;
	/** True when the password was generated, so callers can keep it unprinted. */
	passwordGenerated?: boolean;
	/** Normalized and validated by {@link normalizeTotpInput} before it is stored. */
	totp?: string;
	/** Digits only, checked by {@link normalizeCardNumber}. */
	number?: string;
	cvv?: string;
}

export interface ExplicitStdinInputs extends ItemTextInputs {
	fieldFileFlag?: string;
	fieldFiles?: string[];
}

export async function resolveItemTextInputs(
	inputs: ItemTextInputs,
	stdin: StdinReader,
	generatePassword?: () => Promise<string>,
): Promise<ResolvedItemTextInputs> {
	assertSingleStdinSource(listExplicitStdinInputs(inputs));

	const [notes, password, totp, number, cvv] = await Promise.all([
		resolveOptionalTextSource(familySource(NOTES_FAMILY, inputs), stdin),
		resolveOptionalTextSource(
			familySource(PASSWORD_FAMILY, inputs, generatePassword),
			stdin,
		),
		resolveOptionalTextSource(familySource(TOTP_FAMILY, inputs), stdin),
		resolveOptionalTextSource(familySource(CARD_NUMBER_FAMILY, inputs), stdin),
		resolveOptionalTextSource(familySource(CVV_FAMILY, inputs), stdin),
	]);

	return {
		notes,
		password,
		passwordGenerated: inputs.passwordGenerate ?? false,
		// Validated here rather than at the call sites so every write path gets
		// the check: a malformed seed is only ever noticed at the login it breaks.
		totp: totp === undefined ? undefined : normalizeTotpInput(totp),
		number:
			number === undefined
				? undefined
				: normalizeCardNumber(number, { luhn: inputs.validate !== false }),
		cvv: cvv === undefined ? undefined : normalizeCvv(cvv),
	};
}

/** The {@link TextSource} a family's flags describe, filled from parsed options. */
function familySource(
	family: TextInputFamily,
	inputs: ItemTextInputs,
	generate?: () => Promise<string>,
): TextSource {
	const source: TextSource = {
		label: family.label,
		flagNames: sourceFlagNames(family),
		allowEmpty: family.allowEmpty,
	};

	for (const flag of family.flags) {
		const value = inputs[flag.key];
		switch (flag.kind) {
			case "inline":
				source.inline = value as string | undefined;
				break;
			case "stdin":
				source.stdin = value as boolean | undefined;
				break;
			case "file":
				source.file = value as string | undefined;
				break;
			case "env":
				source.env = value as string | undefined;
				break;
			case "generate":
				source.generate = value && generate ? generate : undefined;
				break;
		}
	}

	return source;
}

export function listExplicitStdinInputs(inputs: ExplicitStdinInputs): string[] {
	const sources: string[] = [];

	for (const family of ITEM_TEXT_FAMILIES) {
		for (const flag of family.flags) {
			const name = flagName(flag.spec);
			if (flag.kind === "stdin" && inputs[flag.key]) {
				sources.push(name);
			} else if (flag.kind === "file" && inputs[flag.key] === "-") {
				sources.push(`${name} -`);
			}
		}
	}

	if (inputs.fieldFileFlag && inputs.fieldFiles) {
		sources.push(
			...stdinSourcesForFieldFiles(inputs.fieldFileFlag, inputs.fieldFiles),
		);
	}

	return sources;
}

export async function resolveOptionalTextSource(
	source: TextSource,
	stdin: StdinReader,
): Promise<string | undefined> {
	const selected = [
		source.inline !== undefined ? "inline" : null,
		source.stdin ? "stdin" : null,
		source.file !== undefined ? "file" : null,
		source.env !== undefined ? "env" : null,
		source.generate !== undefined ? "generate" : null,
	].filter((value): value is string => value !== null);

	if (selected.length > 1) {
		throw new CliError(
			`Choose only one ${source.label} source: ${source.flagNames.join(", ")}`,
			ExitCode.BadArgs,
		);
	}

	if (selected.length === 0) return undefined;

	let value: string;
	if (source.inline !== undefined) {
		value = source.inline;
	} else if (source.stdin) {
		value = await stdin.read();
	} else if (source.file !== undefined) {
		value = await readFileOrStdin(source.file, stdin, source.label);
	} else if (source.generate !== undefined) {
		value = await source.generate();
	} else {
		value = readEnvValue(source.env!, source.label);
	}

	if (!source.allowEmpty && value.length === 0) {
		throw new CliError(`${capitalize(source.label)} cannot be empty`, ExitCode.BadArgs);
	}

	return value;
}

export async function resolveFieldSources(
	sources: FieldSources,
): Promise<ParsedField[]> {
	const fields = sources.inline.map(parseFieldFlag);

	for (const raw of sources.file) {
		const field = parseRequiredSourceField(raw, sources.fileFlag);
		fields.push({
			...field,
			value: await readFileOrStdin(field.value, sources.stdin, field.name),
		});
	}

	for (const raw of sources.env) {
		const field = parseRequiredSourceField(raw, sources.envFlag);
		fields.push({
			...field,
			value: readEnvValue(field.value, field.name),
		});
	}

	return fields;
}

export function assertSingleStdinSource(sources: string[]): void {
	if (sources.length <= 1) return;
	throw new CliError(
		`Only one stdin input source can be used at a time: ${sources.join(", ")}`,
		ExitCode.BadArgs,
	);
}

export function stdinSourcesForFieldFiles(flag: string, raws: string[]): string[] {
	return raws
		.filter((raw) => parseRequiredSourceField(raw, flag).value === "-")
		.map((raw) => `${flag} ${raw}`);
}

export async function readOptionalStdin(stdin: StdinReader): Promise<string | null> {
	const text = await stdin.read();
	return text.length > 0 ? text : null;
}

function parseRequiredSourceField(raw: string, flag: string): ParsedField {
	if (!raw.includes("=")) {
		throw new CliError(`Expected ${flag} k=value`, ExitCode.BadArgs);
	}

	const field = parseFieldFlag(raw);
	if (field.value.length === 0) {
		throw new CliError(`Expected ${flag} ${field.name}=value`, ExitCode.BadArgs);
	}

	return field;
}

async function readFileOrStdin(
	path: string,
	stdin: StdinReader,
	label: string,
): Promise<string> {
	if (path === "-") return stdin.read();

	try {
		return stripFinalNewline(await Bun.file(path).text());
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new CliError(
			`Failed to read ${label} from "${path}": ${message}`,
			ExitCode.BadArgs,
		);
	}
}

function readEnvValue(name: string, label: string): string {
	if (!Object.prototype.hasOwnProperty.call(process.env, name)) {
		throw new CliError(
			`Environment variable ${name} is not set for ${label}`,
			ExitCode.BadArgs,
		);
	}
	return process.env[name] ?? "";
}

async function readStdinText(): Promise<string> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of Bun.stdin.stream()) {
		chunks.push(chunk);
	}
	return stripFinalNewline(Buffer.concat(chunks).toString());
}

function stripFinalNewline(text: string): string {
	return text.replace(/\r?\n$/, "");
}

function capitalize(value: string): string {
	return value.charAt(0).toUpperCase() + value.slice(1);
}
