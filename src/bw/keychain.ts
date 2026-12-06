import { CliError, ExitCode } from "../cli/errors.ts";
import { runWithDeadline } from "./runner.ts";

/** Where `bwx config master-password` stores the master password. */
export const KEYCHAIN_ACCOUNT = "bitwarden";
export const KEYCHAIN_SERVICE = "bitwarden-master";

/**
 * Reads the master password under the `--timeout` deadline: a Keychain prompt
 * nobody answers or a locked keychain must fail the command, not hang it.
 */
export async function readMasterPassword(): Promise<string> {
	const result = await runWithDeadline(
		[
			"security",
			"find-generic-password",
			"-a",
			KEYCHAIN_ACCOUNT,
			"-s",
			KEYCHAIN_SERVICE,
			"-w",
		],
		{ label: "Keychain lookup" },
	);
	const pw = result.stdout.trim();
	if (result.exitCode !== 0 || !pw) {
		throw new CliError("Master password not found in Keychain", ExitCode.AuthFailed);
	}
	return pw;
}
