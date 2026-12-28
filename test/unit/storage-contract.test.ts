import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import {
	applyLocalConfig,
	exportLocalConfig,
	readLocalConfig,
} from "../../packages/core/src/config/local.ts";
import { resolveConfig } from "../../packages/core/src/config/session.ts";
import { createSessionWriter } from "../../packages/core/src/daemon/checkpoint.ts";
import { namedId } from "../../packages/core/src/session/paths.ts";
import { readStoredSession } from "../../packages/core/src/session/store.ts";
import type {
	CleanupState,
	Endpoint,
	LoginDraft,
	SettingsStore,
	StartReservation,
	Storage,
	StoredSession,
	TemplateSnapshot,
} from "../../packages/core/src/storage/contract.ts";
import {
	sessionStore,
	storage,
	withStorage,
} from "../../packages/core/src/storage/index.ts";

// Keep the second implementation entirely in memory, including its locations.
// The same application services below must work with either implementation.
function memory(): Storage {
	const documents = new Map<
		string,
		NonNullable<ReturnType<SettingsStore["read"]>>
	>();
	const sessions = new Map<string, StoredSession>();
	const instances = new Map<string, Endpoint>();
	const ready = new Set<string>();
	const reservations = new Map<string, StartReservation>();
	const cleanup = new Map<string, CleanupState>();
	const catalogs = new Map<
		string,
		Map<string, { saved: TemplateSnapshot | null; draft: LoginDraft | null }>
	>();
	function conflict(): never {
		throw new CommandError("STORAGE_CONFLICT", "conflict");
	}
	return {
		settings(location) {
			return {
				location,
				readCleanup: () => structuredClone(cleanup.get(location) ?? null),
				saveCleanup(state) {
					cleanup.set(location, structuredClone(state));
				},
				read: () => documents.get(location) ?? null,
				replace(source, expected) {
					if ((documents.get(location)?.revision ?? 0) !== expected) conflict();
					documents.set(location, { revision: expected + 1, source });
					return expected + 1;
				},
			};
		},
		sessionKeys(root) {
			return [
				...new Set([
					...sessions.keys(),
					...instances.keys(),
					...reservations.keys(),
				]),
			]
				.filter((k) => k.startsWith(`${root}/`))
				.map((k) => k.slice(root.length + 1));
		},
		sessionInventory(root) {
			const rows = new Map(
				this.sessionKeys(root).map((key) => {
					const store = this.session(root, key);
					return [
						key,
						structuredClone({
							starting:
								instances.has(join(root, key)) && !ready.has(join(root, key)),
							saved: store.read(),
							reservation: store.reservation(),
							endpoint: store.endpoint(),
						}),
					];
				}),
			);
			return {
				keys: rows.keys(),
				get: (key) =>
					rows.get(key) ?? {
						starting: false,
						saved: null,
						reservation: null,
						endpoint: null,
					},
			};
		},
		templates(root) {
			const catalog =
				catalogs.get(root) ??
				new Map<
					string,
					{ saved: TemplateSnapshot | null; draft: LoginDraft | null }
				>();
			catalogs.set(root, catalog);
			const countSaved = () =>
				[...catalog.values()].filter((t) => t.saved).length;
			function current(key: string, version: string) {
				const item = catalog.get(key);
				if (!item?.saved || item.saved.version !== version || item.draft)
					conflict();
				return item.saved;
			}
			return {
				keys: () => [...catalog.keys()],
				versions: () =>
					Array.from(catalog.values()).flatMap((t) =>
						t.saved ? [t.saved.version] : [],
					),
				hasLoginSession: (name) =>
					[...catalog.values()].some((t) => t.draft?.loginSession === name),
				read: (key) => structuredClone(catalog.get(key) ?? null),
				countSaved,
				saveDraft(key, draft, version) {
					const item = catalog.get(key);
					if (item?.draft || item?.saved?.version !== version) conflict();
					catalog.set(key, {
						saved: item?.saved ?? null,
						draft: structuredClone(draft),
					});
				},
				clearDraft(key, version) {
					const item = catalog.get(key);
					if (!item?.draft || item.saved?.version !== version) conflict();
					if (item.saved) item.draft = null;
					else catalog.delete(key);
				},
				publish(key, saved, limit) {
					if (
						limit !== undefined &&
						!catalog.get(key)?.saved &&
						countSaved() >= limit
					)
						return false;
					catalog.set(key, { saved: structuredClone(saved), draft: null });
					return true;
				},
				remove(key, version) {
					current(key, version);
					catalog.delete(key);
				},
				rename(key, version, target, name) {
					const saved = current(key, version);
					if (catalog.has(target)) conflict();
					catalog.set(target, { saved: { ...saved, name }, draft: null });
					catalog.delete(key);
				},
			};
		},
		session(root, key) {
			const location = join(root, key);
			function current(expected: string) {
				const old = sessions.get(location);
				if (!old || old.revision !== expected) conflict();
				return old;
			}
			function save(data: Omit<StoredSession, "revision">) {
				const revision = crypto.randomUUID();
				sessions.set(location, structuredClone({ ...data, revision }));
				return revision;
			}
			return {
				location,
				read: () => structuredClone(sessions.get(location) ?? null),
				claim(expected) {
					return save({ ...current(expected), lastUsedAt: null });
				},
				reserve(value) {
					reservations.set(location, structuredClone(value));
				},
				reservation() {
					return structuredClone(reservations.get(location) ?? null);
				},
				clearReservation() {
					if (!ready.has(location)) instances.delete(location);
					reservations.delete(location);
				},
				endpoint() {
					return ready.has(location)
						? structuredClone(instances.get(location) ?? null)
						: null;
				},
				beginStart(expected, instance, token) {
					if ((sessions.get(location)?.revision ?? null) !== expected)
						conflict();
					ready.delete(location);
					instances.set(location, { ...instance, token });
					return expected === null
						? null
						: save({ ...current(expected), lastUsedAt: null });
				},
				finishStop(id, activity) {
					if (activity) {
						if (instances.get(location)?.id !== id) conflict();
						sessions.set(location, {
							...current(activity.revision),
							lastUsedAt: activity.lastUsedAt,
						});
					}
					if (instances.get(location)?.id === id) {
						instances.delete(location);
						ready.delete(location);
					}
				},
				remove(expected) {
					current(expected);
					sessions.delete(location);
					reservations.delete(location);
					ready.delete(location);
					instances.delete(location);
				},
				rename(expected, nextKey, name) {
					const saved = current(expected);
					const next = join(root, nextKey);
					if (sessions.has(next)) conflict();
					const revision = crypto.randomUUID();
					sessions.set(next, {
						...saved,
						revision,
						record: { ...(saved.record as object), name },
					});
					sessions.delete(location);
					reservations.delete(location);
					ready.delete(location);
					instances.delete(location);
					return revision;
				},
				publish(expected, record, tabs, instanceId) {
					if (
						instanceId !== undefined &&
						instances.get(location)?.id !== instanceId
					)
						conflict();
					if ((sessions.get(location)?.revision ?? null) !== expected)
						conflict();
					if (instanceId) {
						ready.add(location);
						reservations.delete(location);
					}
					return save({ record, tabs, lastUsedAt: null });
				},
				replace(expected, record) {
					return save({ ...current(expected), record });
				},
				reset(expected, record, lastUsedAt) {
					current(expected);
					return save({ record, tabs: null, lastUsedAt });
				},
				checkpoint(expected, tabs) {
					sessions.set(location, {
						...current(expected),
						tabs: structuredClone(tabs),
					});
				},
				saveUsage(expected, lastUsedAt) {
					sessions.set(location, { ...current(expected), lastUsedAt });
				},
			};
		},
	};
}

for (const backend of ["local", "memory"]) {
	test(`${backend} stores publish whole sessions and fence the previous daemon`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "boathook-contract-"));
		const root = join(dir, "state");
		const previous = process.env.BOATHOOK_STATE_DIR;
		process.env.BOATHOOK_STATE_DIR = root;
		try {
			await withStorage(
				backend === "memory" ? memory() : storage(),
				async () => {
					const name = "contract";
					const directory = join(root, "sessions", namedId(name));
					await mkdir(directory, { recursive: true, mode: 0o700 });
					const source = '// test\n{"session":{"stopIfIdleFor":"45m"}}';
					expect(applyLocalConfig(source, 0)).toBe(1);
					expect(() => applyLocalConfig("{}", 0)).toThrow(CommandError);
					expect(await exportLocalConfig()).toEqual({ source, revision: 1 });
					const record = { name, config: await resolveConfig({}, dir) };
					expect(record.config.session?.stopIfIdleFor).toBe("45m");
					const tabs = {
						version: 2 as const,
						tabs: [{ id: "t-1", url: "about:blank" }],
						activeTabId: "t-1",
					};
					const instance = {
						id: crypto.randomUUID(),
						pid: process.pid,
						socketPath: "example.sock",
					};
					const writer = createSessionWriter(
						directory,
						null,
						Date.now,
						instance,
					);
					expect(storage().sessionKeys(root)).toEqual([namedId(name)]);
					expect(
						storage().sessionInventory(root).get(namedId(name)).starting,
					).toBe(true);
					writer.publish(record, tabs);
					const inventory = storage().sessionInventory(root);
					expect(inventory.get(namedId(name)).starting).toBe(false);
					writer.usage.touch();
					writer.usage.save();
					const saved = readStoredSession(directory);
					assert(saved);
					const next = createSessionWriter(directory, saved, Date.now, {
						...instance,
						id: crypto.randomUUID(),
					});
					writer.release();
					expect(readStoredSession(directory)?.lastUsedAt).toBeNull();
					next.publish(record, tabs);
					expect(inventory.get(namedId(name)).endpoint?.id).toBe(instance.id);
					expect(inventory.get(namedId(name)).saved?.tabs).toEqual(tabs);
					next.replace({ ...record, template: "new" });
					for (const stale of [
						() => writer.replace(record),
						() => writer.checkpoint({ version: 2, tabs: [] }),
						() => writer.usage.save(),
					]) {
						expect(stale).toThrow(CommandError);
					}
					expect(readStoredSession(directory)).toMatchObject({
						record: { template: "new" },
						tabs,
						lastUsedAt: null,
					});
					const state = sessionStore(directory);
					const latest = state.read();
					assert(latest);
					const when = "2026-12-01T09:00:00.000Z";
					next.release();
					const reset = state.reset(latest.revision, record, when);
					expect(readStoredSession(directory)).toMatchObject({
						tabs: null,
						lastUsedAt: when,
					});
					expect(() => next.checkpoint(tabs)).toThrow(CommandError);
					const updated = state.rename(reset, namedId("renamed"), "renamed");
					expect(state.read()).toBeNull();
					storage().session(root, namedId("renamed")).remove(updated);
					expect(storage().sessionKeys(root)).toEqual([]);
					const templates = storage().templates(root);
					const key = namedId("example");
					const draft = {
						name: "example",
						loginSession: "login-example",
						url: "https://example.test",
					};
					const snapshot = {
						name: "example",
						version: crypto.randomUUID(),
						savedAt: when,
						state: "ready" as const,
					};
					templates.saveDraft(key, draft);
					expect(templates.hasLoginSession(draft.loginSession)).toBe(true);
					expect(templates.read(key)).toEqual({ saved: null, draft });
					expect(templates.publish(key, snapshot, 1)).toBe(true);
					expect(templates.read(key)).toEqual({ saved: snapshot, draft: null });
					expect(templates.hasLoginSession(draft.loginSession)).toBe(false);
					templates.remove(key, snapshot.version);
					expect(templates.countSaved()).toBe(0);
				},
			);
		} finally {
			if (previous === undefined) delete process.env.BOATHOOK_STATE_DIR;
			else process.env.BOATHOOK_STATE_DIR = previous;
			await rm(dir, { recursive: true, force: true });
		}
	});
}

test("concurrent callers can use independent stores for the same root", async () => {
	const installed = storage();
	const rows = await Promise.all(
		["1d", "2d"].map((deleteIfIdleFor) =>
			withStorage(memory(), async () => {
				applyLocalConfig(JSON.stringify({ session: { deleteIfIdleFor } }), 0);
				await Promise.resolve();
				return (await readLocalConfig()).session?.deleteIfIdleFor;
			}),
		),
	);
	expect(rows).toEqual(["1d", "2d"]);
	expect(storage()).toBe(installed);
});
