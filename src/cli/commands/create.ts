import type { Command } from "commander";
import { getGlobalOpts } from "../program.ts";
import { CliError, ExitCode } from "../errors.ts";
import { runBwOrThrow } from "../../bw/runner.ts";
import { withSession } from "../../bw/session.ts";
import { buildNewItem, bwEncode } from "../../bw/encoding.ts";
import { generateSecret } from "../../bw/generate.ts";
import { resolveFolderRef } from "../../bw/folders.ts";
import { BW_TYPE_FROM_NAME, itemTypeLabel } from "../../bw/types.ts";
import {
	assertSingleStdinSource,
	collect,
	listExplicitStdinInputs,
	readOptionalStdin,
	resolveFieldSources,
	resolveItemTextInputs,
	StdinReader,
} from "../input.ts";
import { registerItemTextOptions } from "../text-input-families.ts";
import {
	assertCardIntent,
	registerCardOptions,
	resolveCardPatch,
} from "../card-options.ts";
import {
	assertFlagsFitType,
	emitWriteResult,
	readJsonItem,
	type TypedWriteInputs,
} from "../item-writes.ts";

interface CreateOptions extends TypedWriteInputs {
	type: string;
	name?: string;
	field: string[];
	fieldFile: string[];
	fieldEnv: string[];
	folder?: string;
	favorite?: boolean;
	fromJson?: boolean;
	generateLength?: number;
}

const ITEM_TYPES = ["login", "note", "card"] as const;
type CreateItemType = (typeof ITEM_TYPES)[number];

export function registerCreate(program: Command): void {
	const command = program
		.command("create").alias("add")
		.description("Create a new vault item")
		.option("--type <type>", "Item type: login|note|card", "note")
		.option("--name <name>", "Item name")
		.option("--username <user>", "Username (login items only)");

	registerItemTextOptions(command);
	registerCardOptions(command)
		.option("--uri <url>", "URI (repeatable)", collect, [])
		.option("--field <kv>", "Custom field k=v (repeatable)", collect, [])
		.option("--field-file <kv>", "Custom field value from file k=path (repeatable)", collect, [])
		.option("--field-env <kv>", "Custom field value from env var k=ENV (repeatable)", collect, [])
		.option("--folder <name|id>", "Folder name or ID")
		.option("--favorite", "Mark as favorite")
		.option("--from-json", "Read full item JSON from stdin")
		.action(async function (
			this: Command,
			localOpts: CreateOptions,
		) {
			const opts = getGlobalOpts(this);
			const stdin = new StdinReader();

			let encoded: string;
			let generated = false;

			if (localOpts.fromJson) {
				encoded = await readJsonItem(stdin);
			} else {
				if (!localOpts.name) {
					throw new CliError("--name is required", ExitCode.BadArgs);
				}

				if (!ITEM_TYPES.includes(localOpts.type as CreateItemType)) {
					throw new CliError(
						`Invalid type "${localOpts.type}". Valid: ${ITEM_TYPES.join(", ")}`,
						ExitCode.BadArgs,
					);
				}
				const type = localOpts.type as CreateItemType;

				assertFlagsFitType(
					localOpts,
					BW_TYPE_FROM_NAME[type]!,
					(needed) => `--type ${itemTypeLabel(needed)} (a ${type} cannot store them)`,
				);
				assertCardIntent(localOpts);

				const explicitStdinSources = listExplicitStdinInputs({
					...localOpts,
					fieldFileFlag: "--field-file",
					fieldFiles: localOpts.fieldFile,
				});
				assertSingleStdinSource(explicitStdinSources);

				const textInputs = await resolveItemTextInputs(localOpts, stdin, () =>
					generateSecret({ length: localOpts.generateLength }),
				);
				generated = textInputs.passwordGenerated ?? false;
				let notes = textInputs.notes;

				// Backward compatibility: piped create input becomes note content.
				if (
					notes === undefined &&
					textInputs.password === undefined &&
					explicitStdinSources.length === 0 &&
					!process.stdin.isTTY
				) {
					notes = (await readOptionalStdin(stdin)) ?? undefined;
				}

				const fields = await resolveFieldSources({
					inline: localOpts.field,
					file: localOpts.fieldFile,
					env: localOpts.fieldEnv,
					fileFlag: "--field-file",
					envFlag: "--field-env",
					stdin,
				});

				const item = buildNewItem({
					type,
					name: localOpts.name,
					notes: notes ?? null,
					username: localOpts.username ?? null,
					password: textInputs.password ?? null,
					totp: textInputs.totp ?? null,
					uris: localOpts.uri,
					card:
						type === "card"
							? resolveCardPatch(localOpts, textInputs)
							: undefined,
					fields,
					folderId: localOpts.folder
						? await resolveFolderRef(localOpts.folder, opts)
						: null,
					favorite: localOpts.favorite ?? false,
				});

				encoded = bwEncode(JSON.stringify(item));
			}

			const result = await withSession(opts, () =>
				runBwOrThrow(["create", "item", encoded]),
			);

			emitWriteResult(result, "Created", generated, opts);
		});
}
