import type { Command } from "commander";
import { getGlobalOpts } from "../program.ts";
import { CliError, ExitCode } from "../errors.ts";
import { runBwOrThrow } from "../../bw/runner.ts";
import { withSession } from "../../bw/session.ts";
import { patchItem, bwEncode } from "../../bw/encoding.ts";
import { generateSecret } from "../../bw/generate.ts";
import { resolveFolderRef } from "../../bw/folders.ts";
import { getItem, withItemLookupHelp } from "../../bw/lookup.ts";
import { BwItemType, itemTypeLabel } from "../../bw/types.ts";
import {
	assertSingleStdinSource,
	collect,
	listExplicitStdinInputs,
	resolveFieldSources,
	resolveItemTextInputs,
	StdinReader,
} from "../input.ts";
import {
	listUsedSourceFlags,
	registerItemTextOptions,
	TOTP_FAMILY,
} from "../text-input-families.ts";
import {
	assertCardIntent,
	registerCardOptions,
	registerCardRemovalOptions,
	resolveCardPatch,
} from "../card-options.ts";
import {
	assertFlagsFitType,
	emitWriteResult,
	readJsonItem,
	type TypedWriteInputs,
} from "../item-writes.ts";

interface EditOptions extends TypedWriteInputs {
	name?: string;
	addField: string[];
	addFieldFile: string[];
	addFieldEnv: string[];
	rmField: string[];
	folder?: string;
	favorite?: boolean;
	fromJson?: boolean;
	generateLength?: number;
}

export function registerEdit(program: Command): void {
	const command = program
		.command("edit")
		.description("Edit an existing vault item")
		.argument("<item>", "Item name or ID")
		.option("--name <name>", "New name")
		.option("--username <user>", "New username");

	registerItemTextOptions(command).option(
		"--rm-totp",
		"Remove the stored TOTP secret",
	);
	registerCardOptions(command);
	registerCardRemovalOptions(command)
		.option("--uri <url>", "Set URIs (repeatable, replaces all)", collect, [])
		.option("--add-field <kv>", "Add/update field k=v", collect, [])
		.option("--add-field-file <kv>", "Add/update field value from file k=path", collect, [])
		.option("--add-field-env <kv>", "Add/update field value from env var k=ENV", collect, [])
		.option("--rm-field <name>", "Remove field by name", collect, [])
		.option("--folder <name|id>", "Move to folder ('none' to unfile)")
		.option("--favorite", "Set favorite")
		.option("--no-favorite", "Unset favorite")
		.option("--from-json", "Read full item JSON from stdin (replaces item)")
		.action(async function (
			this: Command,
			item: string,
			localOpts: EditOptions,
		) {
			const opts = getGlobalOpts(this);
			const stdin = new StdinReader();
			let generated = false;

			const result = await withSession(opts, async () => {
				const current = await withItemLookupHelp(item, opts, () => getItem(item), {
					usage: "bwx edit <id>",
				});

				let encoded: string;

				if (localOpts.fromJson) {
					encoded = await readJsonItem(stdin);
				} else {
					assertFlagsFitType(
						localOpts,
						current.type,
						(needed) =>
							`a ${itemTypeLabel(needed)} item, but "${current.name}" is a ${itemTypeLabel(current.type)}`,
					);
					assertTotpIntent(localOpts);
					assertCardIntent(localOpts);

					assertSingleStdinSource(
						listExplicitStdinInputs({
							...localOpts,
							fieldFileFlag: "--add-field-file",
							fieldFiles: localOpts.addFieldFile,
						}),
					);

					const textInputs = await resolveItemTextInputs(localOpts, stdin, () =>
						generateSecret({ length: localOpts.generateLength }),
					);
					generated = textInputs.passwordGenerated ?? false;

					const addFields = await resolveFieldSources({
						inline: localOpts.addField,
						file: localOpts.addFieldFile,
						env: localOpts.addFieldEnv,
						fileFlag: "--add-field-file",
						envFlag: "--add-field-env",
						stdin,
					});

					const patched = patchItem(current, {
						name: localOpts.name,
						notes: textInputs.notes,
						username: localOpts.username,
						password: textInputs.password,
						totp: localOpts.rmTotp ? null : textInputs.totp,
						uris: localOpts.uri.length > 0 ? localOpts.uri : undefined,
						card:
							current.type === BwItemType.Card
								? resolveCardPatch(localOpts, textInputs, current.card)
								: undefined,
						addFields,
						rmFields: localOpts.rmField,
						folderId: localOpts.folder
							? await resolveFolderRef(localOpts.folder, opts)
							: undefined,
						favorite: localOpts.favorite,
					});
					encoded = bwEncode(JSON.stringify(patched));
				}

				return runBwOrThrow(["edit", "item", current.id, encoded]);
			});

			emitWriteResult(result, "Updated", generated, opts);
		});
}

/**
 * Setting and clearing the same secret in one call has no sensible winner, and
 * picking one silently would either drop a seed or fail to remove one.
 */
function assertTotpIntent(localOpts: EditOptions): void {
	if (!localOpts.rmTotp) return;

	const setters = listUsedSourceFlags(TOTP_FAMILY, localOpts);

	if (setters.length > 0) {
		throw new CliError(
			`--rm-totp cannot be combined with ${setters.join(", ")}.`,
			ExitCode.BadArgs,
		);
	}
}
