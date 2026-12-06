import type { Command } from "commander";

/**
 * Every value `create` and `edit` can read from an inline flag, stdin, a file or
 * an environment variable — notes, password, TOTP secret, card number, CVV —
 * declared once as data. Reading those sources lives in `input.ts`; card values
 * that are plain flags live in `card-options.ts`.
 */

export interface ItemTextInputs {
	notes?: string;
	notesFile?: string;
	password?: string;
	passwordStdin?: boolean;
	passwordFile?: string;
	passwordEnv?: string;
	passwordGenerate?: boolean;
	totp?: string;
	totpStdin?: boolean;
	totpFile?: string;
	totpEnv?: string;
	number?: string;
	numberStdin?: boolean;
	numberFile?: string;
	numberEnv?: string;
	cvv?: string;
	cvvStdin?: boolean;
	cvvFile?: string;
	cvvEnv?: string;
	/** `--no-validate` sets this false, skipping the card number's Luhn check. */
	validate?: boolean;
}


/** The item type a value can only be stored on. */
export type ItemTypeName = "login" | "card";

/** Which slot of a {@link TextSource} a flag fills. */
type TextSourceKind = "inline" | "stdin" | "file" | "env" | "generate";

interface TextInputFlag {
	/** Commander option spec, e.g. `--password-file <path>`. */
	spec: string;
	description: string;
	/** The property commander derives from `spec`. */
	key: Exclude<keyof ItemTextInputs, "validate">;
	kind: TextSourceKind;
}

/**
 * One value a caller can supply, and every flag that can supply it. Option
 * registration, the "choose only one source" error, the stdin-conflict check and
 * the item-type guards all read from here, so adding a source touches one table
 * rather than both write commands and three hand-kept lists.
 */
export interface TextInputFamily {
	/** Names the value in error messages. */
	label: string;
	flags: TextInputFlag[];
	/** The only item type with anywhere to store the value; unset means any. */
	itemType?: ItemTypeName;
	/** Whether empty is a legitimate value — it is, for notes. */
	allowEmpty?: boolean;
}

export const NOTES_FAMILY: TextInputFamily = {
	label: "notes",
	allowEmpty: true,
	flags: [
		{
			spec: "--notes <text>",
			description: "Notes content",
			key: "notes",
			kind: "inline",
		},
		{
			spec: "--notes-file <path>",
			description: "Read notes from file (use - for stdin)",
			key: "notesFile",
			kind: "file",
		},
	],
};

export const PASSWORD_FAMILY: TextInputFamily = {
	label: "password",
	itemType: "login",
	flags: [
		{
			spec: "--password <pass>",
			description: "Password (login items only)",
			key: "password",
			kind: "inline",
		},
		{
			spec: "--password-stdin",
			description: "Read password from stdin",
			key: "passwordStdin",
			kind: "stdin",
		},
		{
			spec: "--password-file <path>",
			description: "Read password from file (use - for stdin)",
			key: "passwordFile",
			kind: "file",
		},
		{
			spec: "--password-env <name>",
			description: "Read password from environment variable",
			key: "passwordEnv",
			kind: "env",
		},
		{
			spec: "--password-generate",
			description: "Generate the password; it is never printed",
			key: "passwordGenerate",
			kind: "generate",
		},
	],
};

export const TOTP_FAMILY: TextInputFamily = {
	label: "TOTP secret",
	itemType: "login",
	flags: [
		{
			spec: "--totp <secret>",
			description: "TOTP secret: base32 or otpauth:// URI (login items only)",
			key: "totp",
			kind: "inline",
		},
		{
			spec: "--totp-stdin",
			description: "Read the TOTP secret from stdin",
			key: "totpStdin",
			kind: "stdin",
		},
		{
			spec: "--totp-file <path>",
			description: "Read the TOTP secret from file (use - for stdin)",
			key: "totpFile",
			kind: "file",
		},
		{
			spec: "--totp-env <name>",
			description: "Read the TOTP secret from environment variable",
			key: "totpEnv",
			kind: "env",
		},
	],
};

export const CARD_NUMBER_FAMILY: TextInputFamily = {
	label: "card number",
	itemType: "card",
	flags: [
		{
			spec: "--number <number>",
			description: "Card number (card items only)",
			key: "number",
			kind: "inline",
		},
		{
			spec: "--number-stdin",
			description: "Read the card number from stdin",
			key: "numberStdin",
			kind: "stdin",
		},
		{
			spec: "--number-file <path>",
			description: "Read the card number from file (use - for stdin)",
			key: "numberFile",
			kind: "file",
		},
		{
			spec: "--number-env <name>",
			description: "Read the card number from environment variable",
			key: "numberEnv",
			kind: "env",
		},
	],
};

export const CVV_FAMILY: TextInputFamily = {
	label: "CVV",
	itemType: "card",
	flags: [
		{
			spec: "--cvv <cvv>",
			description: "Card security code (card items only)",
			key: "cvv",
			kind: "inline",
		},
		{
			spec: "--cvv-stdin",
			description: "Read the CVV from stdin",
			key: "cvvStdin",
			kind: "stdin",
		},
		{
			spec: "--cvv-file <path>",
			description: "Read the CVV from file (use - for stdin)",
			key: "cvvFile",
			kind: "file",
		},
		{
			spec: "--cvv-env <name>",
			description: "Read the CVV from environment variable",
			key: "cvvEnv",
			kind: "env",
		},
	],
};

export const ITEM_TEXT_FAMILIES = [
	NOTES_FAMILY,
	PASSWORD_FAMILY,
	TOTP_FAMILY,
	CARD_NUMBER_FAMILY,
	CVV_FAMILY,
];

export function flagName(spec: string): string {
	return spec.split(" ")[0]!;
}

export function sourceFlagNames(family: TextInputFamily): string[] {
	return family.flags.map((flag) => flagName(flag.spec));
}

/**
 * Registers every flag that can supply notes, a password, a TOTP secret, a card
 * number, or a CVV, plus the length modifier `--password-generate` takes. `create` and `edit` accept the
 * identical set and {@link resolveItemTextInputs} is their only reader, so the
 * set is declared once here instead of per command.
 */
export function registerItemTextOptions(command: Command): Command {
	for (const family of ITEM_TEXT_FAMILIES) {
		for (const flag of family.flags) {
			command.option(flag.spec, flag.description);
		}
	}

	return command
		.option(
			"--generate-length <n>",
			"Length for --password-generate",
			(value) => Number.parseInt(value, 10),
		)
		.option("--no-validate", "Skip the card number's Luhn check");
}

/**
 * The `[key, flag]` pairs a command must reject on an item of any other type,
 * because `buildNewItem` and `patchItem` have nowhere to put them and would
 * accept the value only to drop it.
 */
export function typeOnlyTextInputFlags(
	itemType: ItemTypeName,
): Array<[keyof ItemTextInputs, string]> {
	return ITEM_TEXT_FAMILIES.filter((family) => family.itemType === itemType).flatMap(
		(family) =>
			family.flags.map(
				(flag) =>
					[flag.key, flagName(flag.spec)] as [keyof ItemTextInputs, string],
			),
	);
}

export function loginOnlyTextInputFlags(): Array<[keyof ItemTextInputs, string]> {
	return typeOnlyTextInputFlags("login");
}

/** The flags a caller actually used to supply this family's value. */
export function listUsedSourceFlags(
	family: TextInputFamily,
	inputs: ItemTextInputs,
): string[] {
	return family.flags
		.filter((flag) => inputs[flag.key] !== undefined)
		.map((flag) => flagName(flag.spec));
}
