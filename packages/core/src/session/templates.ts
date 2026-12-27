import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { copyProfile } from "../browser/profile.ts";
import { globalSettings, readLocalConfig } from "../config/local.ts";
import { createLogger } from "../runtime/logger.ts";
import { ensurePrivateDirectory } from "../storage/files.ts";
import { storage } from "../storage/index.ts";
import { lockDirectory, stateRoot } from "../storage/paths.ts";
import { withOrderedLocks, withPathLock } from "./lock.ts";
import { profileNameSchema } from "./name.ts";
import { isSessionId, namedId } from "./paths.ts";
import { listDirectories } from "./store.ts";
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

function versionsPath() {
	return join(stateRoot(), "templates");
}
function lockPath(key: string, kind: "edit" | "profiles") {
	return join(lockDirectory(), `template-${key}.${kind}.lock`);
}
function catalog() {
	return storage().templates(stateRoot());
}
function publishedVersions() {
	const versions = catalog().versions();
	if (!versions) inconsistentTemplate();
	return new Set(versions.map((value) => versionSchema.parse(value)));
}

function withCatalogLock<T>(run: () => Promise<T>) {
	return withPathLock(join(lockDirectory(), "template-catalog.lock"), run);
}

function cleanupPending(name: string) {
	return new CommandError(
		"TEMPLATE_CLEANUP_PENDING",
		t("session.templates.cleanupPending", { name }),
		1,
	);
}

// A staged directory belongs to one removal, even if the name is later reused.
// The edit lock excludes a second publisher or a rename into this name.
async function pendingRemoval(key: string) {
	const base = versionsPath();
	const parent = lstatSync(base, { throwIfNoEntry: false });
	if (!parent) return;
	if (!parent.isDirectory() || parent.uid !== process.getuid?.())
		inconsistentTemplate();
	const prefix = `.removing-${key}-`;
	const paths = (await listDirectories(base)).filter((path) =>
		basename(path).startsWith(prefix),
	);
	const [path] = paths;
	if (!path) return;
	const version = basename(path).slice(prefix.length);
	const info = lstatSync(path);
	if (
		paths.length !== 1 ||
		!versionSchema.safeParse(version).success ||
		!info.isDirectory() ||
		info.uid !== process.getuid?.()
	)
		inconsistentTemplate();
	return { path, version };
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

export async function assertTemplateCapacity(key: string) {
	const limit = await capacity();
	if (
		limit !== undefined &&
		!catalog().read(key)?.saved &&
		catalog().countSaved() >= limit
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

async function readTemplate(key: string) {
	const current = catalog().read(key);
	const saved = templateSchema.nullish().parse(current?.saved) ?? null;
	const draft = draftSchema.nullish().parse(current?.draft);
	const name = draft?.name ?? saved?.name;
	if (!name) return null;
	if (namedId(name) !== key || (saved && saved.name !== name))
		inconsistentTemplate();
	if (saved) {
		for (const path of [versionsPath(), join(versionsPath(), saved.version)]) {
			const info = lstatSync(path, { throwIfNoEntry: false });
			if (!info?.isDirectory() || info.uid !== process.getuid?.())
				inconsistentTemplate();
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

function inspectTemplate(key: string) {
	return withPathLock(lockPath(key, "profiles"), () => readTemplate(key));
}

export function getTemplate(name: string) {
	return inspectTemplate(namedId(name));
}

export async function listTemplates() {
	const keys = catalog().keys();
	if (!keys.every(isSessionId)) inconsistentTemplate();
	const templates = await Promise.all(keys.map(inspectTemplate));
	return templates
		.filter((template) => template !== null)
		.sort((a, b) => a.name.localeCompare(b.name));
}

// Edits may launch or stop a session. Deriving only holds the profile-copy lock,
// so a session can take a saved snapshot while a new login is in progress.
export function editTemplate<T>(
	name: string,
	action: (
		key: string,
		current: Awaited<ReturnType<typeof readTemplate>>,
	) => Promise<T>,
	waitMs?: number,
) {
	const key = namedId(name);
	return withPathLock(
		lockPath(key, "edit"),
		async () => {
			if (await pendingRemoval(key)) throw cleanupPending(name);
			return action(key, await readTemplate(key));
		},
		waitMs,
	);
}

export function deriveTemplate(name: string, profilePath: string) {
	const key = namedId(name);
	return withPathLock(lockPath(key, "profiles"), async () => {
		const current = await readTemplate(key);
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
		await copyProfile(join(versionsPath(), current.saved.version), profilePath);
		return {
			...current.saved,
			pendingTemplateDraft: current.draft ? name : undefined,
		};
	});
}

export async function writeLoginDraft(
	key: string,
	name: string,
	version: string | undefined,
	url: string,
) {
	const draft = {
		name,
		loginSession: `login-${name.slice(0, 20)}-${randomUUID()}`,
		url,
	};

	catalog().saveDraft(key, draft, version);
	return draft;
}

export async function clearLoginDraft(
	key: string,
	version: string | undefined,
) {
	catalog().clearDraft(key, version);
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
	const current = await readTemplate(namedId(name));
	if (!current?.draft) throw loginNotFound(name);
	return current.draft.loginSession;
}

function warnCleanup(current: Template, error: unknown) {
	createLogger().warn(t("session.templates.templateSavedOldVersionsHaveNot"), {
		template: current.name,
		error: String(error),
	});
}
// Never treat a missing catalog as permission to collect all existing profiles.
// Pending copies have non-UUID names and are not candidates for collection.
async function existingVersions(versions: string) {
	const paths = (await listDirectories(versions)).filter(
		(path) => versionSchema.safeParse(basename(path)).success,
	);
	if (paths.length && !catalog().countSaved()) inconsistentTemplate();
	return paths;
}

export async function saveProfileTemplate(
	key: string,
	name: string,
	source: string | { from: string },
	url: string | undefined,
	verify?: (profile: string) => Promise<void>,
): Promise<Template> {
	const version = randomUUID();
	const versions = ensurePrivateDirectory(versionsPath());
	const directory = join(versions, version);
	const stage = join(versions, `.pending-${version}`);
	const record: Template = {
		name,
		version,
		url,
		state: verify ? "ready" : "unchecked",
		savedAt: new Date().toISOString(),
	};
	let cleanup: string[] = [];
	try {
		if (typeof source === "string") await copyProfile(source, stage);
		else await importTemplateSource(source.from, stage);
		ensurePrivateDirectory(stage);
		await verify?.(stage);
		await withPathLock(lockPath(key, "profiles"), async () => {
			const limit = await capacity();
			// Only publication and the orphan scan share a lock. Profile copies and verification run concurrently.
			await withCatalogLock(async () => {
				const candidates = await existingVersions(versions);
				await rename(stage, directory);
				try {
					if (!catalog().publish(key, record, limit) && limit !== undefined)
						throw limitReached(limit);
				} catch (error) {
					// First publication can fail after linking the committed database.
					// Keep the profile if publication succeeded or cannot be confirmed.
					try {
						if (!catalog().versions()?.includes(version))
							await rm(directory, { recursive: true, force: true });
					} catch (cleanupError) {
						warnCleanup(record, cleanupError);
					}
					throw error;
				}
				try {
					const referenced = publishedVersions();
					if (referenced.has(version))
						cleanup = candidates.filter(
							(path) => !referenced.has(basename(path)),
						);
				} catch (error) {
					warnCleanup(record, error);
				}
			});
		});
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
	for (const path of cleanup)
		await rm(path, { recursive: true, force: true }).catch((error: unknown) =>
			warnCleanup(record, error),
		);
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

// Hold the same catalog lock as publication only for the directory switch and
// conditional removal. Recursive cleanup cannot expose a partial live version.
async function stageRemoval(key: string, name: string) {
	const pending = await pendingRemoval(key);
	if (pending) {
		const entry = catalog().read(key);
		if (!entry) {
			// A retry after commit must never collect another template's profile.
			if (publishedVersions().has(pending.version)) inconsistentTemplate();
			return pending.path;
		}
		// Interrupted between rename and commit. Only restore the exact live version.
		const live = join(versionsPath(), pending.version);
		const saved = templateSchema.parse(entry.saved);
		if (
			saved.name !== name ||
			saved.version !== pending.version ||
			entry.draft ||
			lstatSync(live, { throwIfNoEntry: false })
		)
			inconsistentTemplate();
		await rename(pending.path, live);
	}
	const current = await readTemplate(key);
	if (current?.draft) throw draftInProgress(name);
	if (!current?.saved)
		throw new CommandError(
			"TEMPLATE_NOT_FOUND",
			t("session.templates.templateDeleteNotFoundPleaseCheck"),
		);
	const { version } = current.saved;
	const live = join(versionsPath(), version);
	const staged = join(versionsPath(), `.removing-${key}-${version}`);
	if (lstatSync(staged, { throwIfNoEntry: false })) inconsistentTemplate();
	await rename(live, staged);
	try {
		catalog().remove(key, version);
	} catch (error) {
		// A lost reply may also mean the removal already committed.
		try {
			if (publishedVersions().has(version)) await rename(staged, live);
		} catch {
			// Keep the stage for an explicit retry if the catalog or rename is unavailable.
		}
		throw error;
	}
	return staged;
}

export function removeTemplate(name: string) {
	const key = namedId(name);
	return withPathLock(lockPath(key, "edit"), async () => {
		const staged = await withPathLock(lockPath(key, "profiles"), () =>
			withCatalogLock(() => stageRemoval(key, name)),
		);
		try {
			await rm(staged, { recursive: true, force: true });
		} catch {
			throw cleanupPending(name);
		}
	});
}

export function renameTemplate(
	name: string,
	newName: string,
): Promise<Template> {
	const key = namedId(name);
	const target = namedId(newName);
	return withOrderedLocks(
		lockPath(key, "edit"),
		lockPath(target, "edit"),
		async () => {
			const current = await readTemplate(key);
			if (current?.draft) throw draftInProgress(name);
			if (!current?.saved || current.name !== name)
				throw new CommandError(
					"TEMPLATE_NOT_FOUND",
					t("session.templates.templateRenameNotFoundPleaseCheck"),
				);
			if (name === newName) return current.saved;

			const conflict = new CommandError(
				"TEMPLATE_EXISTS",
				t("session.templates.templateNameAlreadyInUsePlease", { newName }),
			);
			if (key === target) throw conflict;
			if (await pendingRemoval(target)) throw cleanupPending(newName);
			const next = { ...current.saved, name: newName };
			await withOrderedLocks(
				lockPath(key, "profiles"),
				lockPath(target, "profiles"),
				async () => {
					if (catalog().read(target)) throw conflict;
					catalog().rename(key, next.version, target, next.name);
				},
			);
			return next;
		},
	);
}
