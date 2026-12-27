import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { copyProfile } from "../browser/profile.ts";
import { globalSettings, readLocalConfig } from "../config/local.ts";
import { createLogger } from "../runtime/logger.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { storage } from "../storage/index.ts";
import { stateRoot } from "../storage/paths.ts";
import { withOrderedLocks, withPathLock } from "./lock.ts";
import { profileNameSchema } from "./name.ts";
import { isSessionId, namedId } from "./paths.ts";
import { listDirectories, renameRecordDirectory } from "./store.ts";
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

function catalog(dir: string) {
	return storage().templates(dirname(dirname(dir)));
}
function limitReached(limit: number) {
	return new CommandError(
		"TEMPLATE_LIMIT_REACHED",
		t("session.limits.templatesReached", { limit }),
	);
}

async function capacity() {
	const { template } = globalSettings(await readLocalConfig());
	const limit = template?.maxSavedCount;
	return typeof limit === "number" ? limit : undefined;
}

export async function assertTemplateCapacity(dir: string) {
	const limit = await capacity();
	if (
		limit !== undefined &&
		!catalog(dir).read(basename(dir))?.saved &&
		catalog(dir).countSaved() >= limit
	)
		throw limitReached(limit);
}

function inconsistentTemplate(): never {
	throw new CommandError(
		"TEMPLATE_RECORD_UNREADABLE",
		t("session.templates.directoryMismatch"),
		1,
	);
}

async function readTemplate(dir: string) {
	const current = catalog(dir).read(basename(dir));
	const saved = templateSchema.nullish().parse(current?.saved) ?? null;
	const draft = draftSchema.nullish().parse(current?.draft);
	const name = draft?.name ?? saved?.name;
	if (!name) return null;
	if (namedId(name) !== basename(dir) || (saved && saved.name !== name))
		inconsistentTemplate();
	if (
		saved &&
		!lstatSync(join(dir, "versions", saved.version, "profile"), {
			throwIfNoEntry: false,
		})?.isDirectory()
	)
		inconsistentTemplate();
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
	const root = stateRoot();
	const directories = storage()
		.templates(root)
		.keys()
		.map((key) => {
			if (!isSessionId(key))
				throw new CommandError(
					"TEMPLATE_NOT_FOUND",
					t("session.templates.templateNotFoundPleaseSaveAnd"),
				);
			return join(root, "templates", key);
		});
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
			const current = await readTemplate(dir);
			// An interrupted rename can leave the other name's profile here. Do not
			// reclaim it as an obsolete version when publishing a fresh template.
			if (
				!current &&
				(await listDirectories(join(dir, "versions"))).some(
					(path) => versionSchema.safeParse(basename(path)).success,
				)
			)
				inconsistentTemplate();
			return action(dir, current);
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
	catalog(dir).saveDraft(basename(dir), draft, version);
	return draft;
}

export async function clearLoginDraft(
	dir: string,
	version: string | undefined,
) {
	catalog(dir).clearDraft(basename(dir), version);
}

export async function isPendingLoginSession(name: string) {
	if (!name.startsWith("login-")) return false;
	return storage().templates(stateRoot()).hasLoginSession(name);
}

export function loginNotFound(name: string) {
	return new CommandError(
		"LOGIN_NOT_FOUND",
		t("session.templates.templateHasNoLoginDraftPlease", { name, name2: name }),
	);
}

export async function requireTemplateLoginSession(name: string) {
	const current = await readTemplate(templateDir(name));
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
		await withPathLock(lockPath(dir, "profiles"), async () => {
			const limit = await capacity();
			if (
				!catalog(dir).publish(basename(dir), record, limit) &&
				limit !== undefined
			)
				throw limitReached(limit);
			published = true;
		});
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
		const { version } = current.saved;
		await withPathLock(lockPath(dir, "profiles"), async () => {
			catalog(dir).remove(basename(dir), version);
			await rm(dir, { recursive: true });
		});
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
					renameRecordDirectory(
						dir,
						target,
						() =>
							catalog(dir).rename(
								basename(dir),
								next.version,
								basename(target),
								next.name,
							),
						conflict,
					),
			);
			return next;
		},
	);
}
