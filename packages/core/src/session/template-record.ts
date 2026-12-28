import { lstatSync } from "node:fs";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { storage } from "../storage/index.ts";
import { stateRoot } from "../storage/paths.ts";
import { profileNameSchema } from "./name.ts";
import { namedId } from "./paths.ts";

export const versionSchema = z.uuid();
export const templateSchema = z.object({
	name: profileNameSchema,
	version: versionSchema,
	url: z.string().optional(),
	state: z.enum(["unchecked", "ready"]),
	savedAt: z.string(),
});
const draftSchema = z.object({
	name: profileNameSchema,
	loginSession: profileNameSchema,
	url: z.string(),
});
export type Template = z.infer<typeof templateSchema>;

export function versionsPath() {
	return join(stateRoot(), "templates");
}
export function inconsistentTemplate(name?: string): never {
	throw new CommandError(
		"TEMPLATE_RECORD_UNREADABLE",
		(name ? `${name} · ` : "") + t("session.templates.directoryMismatch"),
		1,
	);
}

export async function readTemplate(key: string) {
	const current = storage().templates(stateRoot()).read(key);
	const saved = templateSchema.nullish().parse(current?.saved) ?? null;
	const draft = draftSchema.nullish().parse(current?.draft);
	const name = draft?.name ?? saved?.name;
	if (!name) return null;
	if (namedId(name) !== key || (saved && saved.name !== name))
		inconsistentTemplate(name);
	if (saved) {
		for (const path of [versionsPath(), join(versionsPath(), saved.version)]) {
			const info = lstatSync(path, { throwIfNoEntry: false });
			if (!info?.isDirectory() || info.uid !== process.getuid?.())
				inconsistentTemplate(name);
		}
	}
	return {
		name,
		saved,
		draft: draft
			? {
					loginSession: draft.loginSession,
					url: draft.url,
					resume: /* i18n-technical: Executable CLI syntax */ `boathook template login ${name}`,
				}
			: null,
	};
}
