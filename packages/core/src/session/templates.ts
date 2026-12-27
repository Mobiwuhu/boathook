import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { copyProfile } from "../browser/profile.ts";
import { globalSettings, readLocalConfig } from "../config/local.ts";
import { createLogger } from "../runtime/logger.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { stateRoot } from "../storage/paths.ts";
import { withOrderedLocks, withPathLock } from "./lock.ts";
import { profileNameSchema } from "./name.ts";
import { namedId } from "./paths.ts";
import {
	listDirectories,
	readJson,
	renameRecordDirectory,
	writeRecord,
} from "./store.ts";
import { importTemplateSource } from "./template-source.ts";

const versionSchema = z.uuid();
const templateSchema = z.object({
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
const currentSchema = z.object({
	version: versionSchema.optional(),
	draft: draftSchema.optional(),
});
type Template = z.infer<typeof templateSchema>;

function templateDir(name: string) {
	return join(stateRoot(), "templates", namedId(name));
}

function lockPath(dir: string, kind: "edit" | "profiles") {
	const root = stateRoot();
	const run = join(root, "run");
	const locks = join(run, "templates");
	for (const path of [root, dirname(dir), run, locks])
		ensurePrivateDirectory(path);
	return join(locks, `${basename(dir)}.${kind}.lock`);
}

function readCurrent(dir: string) {
	return readJson(join(dir, "current.json"), currentSchema);
}

function withTemplateCatalogLock<T>(run: () => Promise<T>) {
	// A rename must not move a saved pointer while publication counts it.
	return withPathLock(
		join(stateRoot(), "run", "templates", "catalog.lock"),
		run,
	);
}

export async function assertTemplateCapacity(dir: string) {
	if ((await readCurrent(dir))?.version) return;
	const { template } = globalSettings(await readLocalConfig());
	const limit = template?.maxSavedCount;
	if (typeof limit !== "number") return;
	const directories = await listDirectories(join(stateRoot(), "templates"));
	const entries = await Promise.all(directories.map(readCurrent));
	if (entries.filter((entry) => entry?.version).length >= limit)
		throw new CommandError(
			"TEMPLATE_LIMIT_REACHED",
			t("session.limits.templatesReached", { limit }),
		);
}

async function readTemplate(dir: string) {
	const current = await readCurrent(dir);
	const saved = current?.version
		? await readJson(
				join(dir, "versions", current.version, "template.json"),
				templateSchema,
			)
		: null;
	const draft = current?.draft;
	const name = draft?.name ?? saved?.name;
	if (!name) return null;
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

function inspectTemplate(dir: string) {
	if (!existsSync(dir)) return Promise.resolve(null);
	return withPathLock(lockPath(dir, "profiles"), () => readTemplate(dir));
}

export function getTemplate(name: string) {
	return inspectTemplate(templateDir(name));
}

export async function listTemplates() {
	const directories = await listDirectories(join(stateRoot(), "templates"));
	const templates = await Promise.all(directories.map(inspectTemplate));
	return templates
		.filter((template) => template !== null)
		.sort((a, b) => a.name.localeCompare(b.name));
}

// Edits may launch or stop a session. Deriving only holds the profile-copy lock,
// so a session can take a saved snapshot while a new login is in progress.
export function editTemplate<T>(
	name: string,
	action: (
		dir: string,
		current: Awaited<ReturnType<typeof readTemplate>>,
	) => Promise<T>,
	waitMs?: number,
) {
	const dir = templateDir(name);
	return withPathLock(
		lockPath(dir, "edit"),
		async () => {
			if (existsSync(dir)) ensurePrivateDirectory(dir);
			return action(dir, await readTemplate(dir));
		},
		waitMs,
	);
}

export function deriveTemplate(name: string, profilePath: string) {
	const dir = templateDir(name);
	return withPathLock(lockPath(dir, "profiles"), async () => {
		if (existsSync(dir)) ensurePrivateDirectory(dir);
		const current = await readTemplate(dir);
		if (!current?.saved) {
			if (current?.draft)
				throw new CommandError(
					"TEMPLATE_NOT_SAVED",
					t("session.templates.templateHasOnlyLoginDraftPlease", {
						name,
						name2: name,
					}),
				);
			throw new CommandError(
				"TEMPLATE_NOT_FOUND",
				t("session.templates.templateNotFoundPleaseSaveAnd"),
			);
		}
		await copyProfile(
			join(dir, "versions", current.saved.version, "profile"),
			profilePath,
		);
		return {
			...current.saved,
			pendingTemplateDraft: current.draft ? name : undefined,
		};
	});
}

export async function writeLoginDraft(
	dir: string,
	name: string,
	version: string | undefined,
	url: string,
) {
	const draft = {
		name,
		loginSession: `login-${name.slice(0, 20)}-${randomUUID()}`,
		url,
	};
	ensurePrivateDirectory(dir);
	await writeRecord(join(dir, "current.json"), { version, draft });
	return draft;
}

export async function clearLoginDraft(
	dir: string,
	version: string | undefined,
) {
	const path = join(dir, "current.json");
	if (version) await writeRecord(path, { version });
	else await rm(path, { force: true });
}

export async function isPendingLoginSession(name: string) {
	if (!name.startsWith("login-")) return false;
	const dirs = await listDirectories(join(stateRoot(), "templates"));
	const records = await Promise.all(dirs.map(readCurrent));
	return records.some((record) => record?.draft?.loginSession === name);
}

export function loginNotFound(name: string) {
	return new CommandError(
		"LOGIN_NOT_FOUND",
		t("session.templates.templateHasNoLoginDraftPlease", { name, name2: name }),
	);
}

export async function requireTemplateLoginSession(name: string) {
	const current = await readCurrent(templateDir(name));
	if (!current?.draft) throw loginNotFound(name);
	return current.draft.loginSession;
}

async function removeSupersededVersions(versions: string, current: Template) {
	const logger = createLogger();
	function warn(error: unknown) {
		logger.warn(t("session.templates.templateSavedOldVersionsHaveNot"), {
			template: current.name,
			error: String(error),
		});
	}
	const directories = await listDirectories(versions).catch(
		(error: unknown) => {
			warn(error);
			return [];
		},
	);
	for (const directory of directories) {
		const version = basename(directory);
		if (version !== current.version && versionSchema.safeParse(version).success)
			await rm(directory, { recursive: true, force: true }).catch(warn);
	}
}

export async function saveProfileTemplate(
	dir: string,
	name: string,
	source: string | { from: string },
	url: string | undefined,
	verify?: (profile: string) => Promise<void>,
): Promise<Template> {
	const version = randomUUID();
	const versions = ensurePrivateDirectory(join(dir, "versions"));
	const directory = ensurePrivateDirectory(join(versions, version));
	const record: Template = {
		name,
		version,
		url,
		state: verify ? "ready" : "unchecked",
		savedAt: new Date().toISOString(),
	};
	let published = false;
	try {
		const snapshot = join(directory, "profile");
		if (typeof source === "string") await copyProfile(source, snapshot);
		else await importTemplateSource(source.from, snapshot);
		await verify?.(snapshot);
		await writeRecord(join(directory, "template.json"), record);
		await withPathLock(lockPath(dir, "profiles"), () =>
			withTemplateCatalogLock(async () => {
				await assertTemplateCapacity(dir);
				await writeRecord(join(dir, "current.json"), { version });
				published = true;
			}),
		);
	} catch (error) {
		if (!published) await rm(directory, { recursive: true, force: true });
		throw error;
	}
	await removeSupersededVersions(versions, record);
	return record;
}

export function draftInProgress(name: string) {
	return new CommandError(
		"LOGIN_IN_PROGRESS",
		t("session.templates.templateHasLoginDraftPleaseRun", {
			name,
			name2: name,
			name3: name,
		}),
	);
}

export function removeTemplate(name: string) {
	return editTemplate(name, async (dir, current) => {
		if (current?.draft) throw draftInProgress(name);
		if (!current?.saved)
			throw new CommandError(
				"TEMPLATE_NOT_FOUND",
				t("session.templates.templateDeleteNotFoundPleaseCheck"),
			);
		await withPathLock(lockPath(dir, "profiles"), () =>
			rm(dir, { recursive: true }),
		);
	});
}

export function renameTemplate(
	name: string,
	newName: string,
): Promise<Template> {
	const dir = templateDir(name);
	const target = templateDir(newName);
	return withOrderedLocks(
		lockPath(dir, "edit"),
		lockPath(target, "edit"),
		async () => {
			const current = await readTemplate(dir);
			if (current?.draft) throw draftInProgress(name);
			if (!current?.saved || current.name !== name)
				throw new CommandError(
					"TEMPLATE_NOT_FOUND",
					t("session.templates.templateRenameNotFoundPleaseCheck"),
				);
			if (name === newName) return current.saved;
			ensurePrivateDirectory(dir);
			const conflict = new CommandError(
				"TEMPLATE_EXISTS",
				t("session.templates.templateNameAlreadyInUsePlease", { newName }),
			);
			if (dir === target) throw conflict;
			const next = { ...current.saved, name: newName };
			await withOrderedLocks(
				lockPath(dir, "profiles"),
				lockPath(target, "profiles"),
				() =>
					withTemplateCatalogLock(() =>
						renameRecordDirectory(
							dir,
							target,
							() =>
								writeRecord(
									join(target, "versions", next.version, "template.json"),
									next,
								),
							conflict,
						),
					),
			);
			return next;
		},
	);
}
