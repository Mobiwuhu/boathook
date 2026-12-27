import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
	SettingsStore,
	Storage,
	StoredSession,
} from "../../packages/core/src/storage/contract.ts";
import { storage, withStorage } from "../../packages/core/src/storage/index.ts";

// Keep the second implementation entirely in memory, including its locations.
// The same application services below must work with either implementation.
function memory(): Storage {
	const documents = new Map<
		string,
		NonNullable<ReturnType<SettingsStore["read"]>>
	>();
	const sessions = new Map<string, StoredSession>();
	function conflict(): never {
		throw new CommandError("STORAGE_CONFLICT", "conflict");
	}
	return {
		settings(location) {
			return {
				location,
				read: () => documents.get(location) ?? null,
				replace(source, expected) {
					if ((documents.get(location)?.revision ?? 0) !== expected) conflict();
					documents.set(location, { revision: expected + 1, source });
					return expected + 1;
				},
			};
		},
		session(location) {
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
				publish(expected, record, tabs) {
					if ((sessions.get(location)?.revision ?? null) !== expected)
						conflict();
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
					const writer = createSessionWriter(directory, null);
					writer.publish(record, tabs);
					writer.usage.touch();
					writer.usage.save();
					const saved = readStoredSession(directory);
					assert(saved);
					const next = createSessionWriter(directory, saved);
					expect(readStoredSession(directory)?.lastUsedAt).toBeNull();
					next.publish(record, tabs);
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
					const state = storage().session(directory);
					const latest = state.read();
					assert(latest);
					const when = "2026-12-01T09:00:00.000Z";
					state.reset(latest.revision, record, when);
					expect(readStoredSession(directory)).toMatchObject({
						tabs: null,
						lastUsedAt: when,
					});
					expect(() => next.checkpoint(tabs)).toThrow(CommandError);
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
