import { afterEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
	assertSingleStdinSource,
	listExplicitStdinInputs,
	resolveFieldSources,
	resolveItemTextInputs,
	resolveOptionalTextSource,
	StdinReader,
} from "../src/cli/input.ts";
import {
	listUsedSourceFlags,
	loginOnlyTextInputFlags,
	TOTP_FAMILY,
} from "../src/cli/text-input-families.ts";
import { buildProgram } from "../src/cli/program.ts";
import { CliError, ExitCode } from "../src/cli/errors.ts";

const ENV_NAMES = ["BWX_TEST_PASSWORD", "BWX_TEST_FIELD", "BWX_TEST_TOTP"];

afterEach(() => {
	for (const name of ENV_NAMES) {
		delete process.env[name];
	}
});

describe("resolveOptionalTextSource", () => {
	test("resolves inline values", async () => {
		const value = await resolveOptionalTextSource(
			{
				label: "password",
				inline: "secret",
				flagNames: ["--password"],
			},
			new StdinReader(),
		);

		expect(value).toBe("secret");
	});

	test("resolves env values", async () => {
		process.env.BWX_TEST_PASSWORD = "from-env";

		const value = await resolveOptionalTextSource(
			{
				label: "password",
				env: "BWX_TEST_PASSWORD",
				flagNames: ["--password-env"],
			},
			new StdinReader(),
		);

		expect(value).toBe("from-env");
	});

	test("resolves file values and strips one final newline", async () => {
		const path = `${import.meta.dir}/tmp-secret.txt`;
		await Bun.write(path, "from-file\n");

		const value = await resolveOptionalTextSource(
			{
				label: "password",
				file: path,
				flagNames: ["--password-file"],
			},
			new StdinReader(),
		);

		expect(value).toBe("from-file");
		await unlink(path);
	});

	test("rejects multiple sources", async () => {
		expect(
			resolveOptionalTextSource(
				{
					label: "password",
					inline: "secret",
					env: "BWX_TEST_PASSWORD",
					flagNames: ["--password", "--password-env"],
				},
				new StdinReader(),
			),
		).rejects.toThrow(CliError);
	});
});

describe("resolveFieldSources", () => {
	test("combines inline, file, and env field values", async () => {
		const path = `${import.meta.dir}/tmp-field.txt`;
		await Bun.write(path, "file-value\n");
		process.env.BWX_TEST_FIELD = "env-value";

		const fields = await resolveFieldSources({
			inline: ["plain=inline"],
			file: [`!secret=${path}`],
			env: ["token=BWX_TEST_FIELD"],
			fileFlag: "--field-file",
			envFlag: "--field-env",
			stdin: new StdinReader(),
		});

		expect(fields).toEqual([
			{ name: "plain", value: "inline", type: 0 },
			{ name: "secret", value: "file-value", type: 1 },
			{ name: "token", value: "env-value", type: 0 },
		]);
		await unlink(path);
	});

	test("requires file/env field source values", async () => {
		expect(
			resolveFieldSources({
				inline: [],
				file: ["secret"],
				env: [],
				fileFlag: "--field-file",
				envFlag: "--field-env",
				stdin: new StdinReader(),
			}),
		).rejects.toThrow(CliError);
	});
});

describe("resolveItemTextInputs", () => {
	test("combines note and password sources", async () => {
		process.env.BWX_TEST_PASSWORD = "from-env";

		const result = await resolveItemTextInputs(
			{
				notes: "hello",
				passwordEnv: "BWX_TEST_PASSWORD",
			},
			new StdinReader(),
		);

		expect(result).toEqual({
			notes: "hello",
			password: "from-env",
			passwordGenerated: false,
		});
	});

	test("rejects conflicting stdin sources", async () => {
		expect(
			resolveItemTextInputs(
				{
					notesFile: "-",
					passwordStdin: true,
				},
				new StdinReader(),
			),
		).rejects.toThrow(CliError);
	});

	test("normalizes a TOTP secret on its way in", async () => {
		const result = await resolveItemTextInputs(
			{ totp: " gezd gnbv-gy3t qojq " },
			new StdinReader(),
		);
		expect(result.totp).toBe("GEZDGNBVGY3TQOJQ");
	});

	test("reads a TOTP secret from the environment, keeping it out of argv", async () => {
		process.env.BWX_TEST_TOTP = "GEZDGNBVGY3TQOJQ";
		const result = await resolveItemTextInputs(
			{ totpEnv: "BWX_TEST_TOTP" },
			new StdinReader(),
		);
		expect(result.totp).toBe("GEZDGNBVGY3TQOJQ");
	});

	test("rejects a malformed TOTP secret before it reaches the vault", async () => {
		expect(
			resolveItemTextInputs({ totp: "not base32!" }, new StdinReader()),
		).rejects.toThrow(CliError);
	});

	test("rejects two TOTP sources at once", async () => {
		process.env.BWX_TEST_TOTP = "GEZDGNBVGY3TQOJQ";
		expect(
			resolveItemTextInputs(
				{ totp: "GEZDGNBVGY3TQOJQ", totpEnv: "BWX_TEST_TOTP" },
				new StdinReader(),
			),
		).rejects.toThrow(CliError);
	});
});

describe("item text input flags", () => {
	/** Every flag `create` and `edit` must both accept, from one shared table. */
	const SHARED_FLAGS = [
		"--notes",
		"--notes-file",
		"--password",
		"--password-stdin",
		"--password-file",
		"--password-env",
		"--password-generate",
		"--generate-length",
		"--totp",
		"--totp-stdin",
		"--totp-file",
		"--totp-env",
	];

	function optionNames(commandName: string): string[] {
		const command = buildProgram().commands.find(
			(candidate) => candidate.name() === commandName,
		);
		if (!command) throw new Error(`no ${commandName} command`);
		return command.options.map((option) => option.long ?? option.short ?? "");
	}

	test("create and edit accept the identical set", () => {
		expect(optionNames("create")).toEqual(expect.arrayContaining(SHARED_FLAGS));
		expect(optionNames("edit")).toEqual(expect.arrayContaining(SHARED_FLAGS));
	});

	test("treats password and TOTP sources as login-only, but not notes", () => {
		const flags = loginOnlyTextInputFlags().map(([, flag]) => flag);

		expect(flags).toContain("--password");
		expect(flags).toContain("--password-generate");
		expect(flags).toContain("--totp");
		expect(flags).toContain("--totp-env");
		expect(flags).not.toContain("--notes");
		expect(flags).not.toContain("--notes-file");
		// A length modifier, not a value a note would have nowhere to store.
		expect(flags).not.toContain("--generate-length");
	});

	test("every login-only flag is a real option on both commands", () => {
		const flags = loginOnlyTextInputFlags().map(([, flag]) => flag);

		expect(optionNames("create")).toEqual(expect.arrayContaining(flags));
		expect(optionNames("edit")).toEqual(expect.arrayContaining(flags));
	});

	test("names only the sources a caller actually used", () => {
		expect(
			listUsedSourceFlags(TOTP_FAMILY, { totpEnv: "NAME", password: "pw" }),
		).toEqual(["--totp-env"]);
		expect(listUsedSourceFlags(TOTP_FAMILY, { totpStdin: true })).toEqual([
			"--totp-stdin",
		]);
		expect(listUsedSourceFlags(TOTP_FAMILY, {})).toEqual([]);
	});
});

describe("stdin source validation", () => {
	test("lists explicit stdin sources", () => {
		expect(
			listExplicitStdinInputs({
				passwordStdin: true,
				fieldFileFlag: "--field-file",
				fieldFiles: ["secret=-"],
			}),
		).toEqual(["--password-stdin", "--field-file secret=-"]);
	});

	test("rejects multiple explicit stdin sources", () => {
		try {
			assertSingleStdinSource(["--password-stdin", "--notes-file -"]);
		} catch (err) {
			expect(err).toBeInstanceOf(CliError);
			expect((err as CliError).exitCode).toBe(ExitCode.BadArgs);
		}
	});
});
