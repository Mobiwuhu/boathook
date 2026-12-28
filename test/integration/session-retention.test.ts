import {
	afterEach,
	beforeEach,
	expect,
	setSystemTime,
	spyOn,
	test,
} from "bun:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdtemp, rm, symlink } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../../packages/core/src/config/session.ts";
import { openSessionSocket } from "../../packages/core/src/daemon/server.ts";
import { instanceCommand } from "../../packages/core/src/ipc/protocol.ts";
import { instanceArgument } from "../../packages/core/src/runtime/process-identity.ts";
import { withPathLock } from "../../packages/core/src/session/lock.ts";
import {
	namedId,
	prepareSessionDirectories,
	sessionPaths,
} from "../../packages/core/src/session/paths.ts";
import { sweepSessions } from "../../packages/core/src/session/retention.ts";
import {
	runRetentionWorker,
	scheduleRemoval,
} from "../../packages/core/src/session/retention-worker.ts";
import {
	readSession,
	writeRecord,
} from "../../packages/core/src/session/store.ts";
import {
	removeExpiredSession,
	reseedSession,
} from "../../packages/core/src/session/supervisor.ts";
import {
	editTemplate,
	saveProfileTemplate,
	writeLoginDraft,
} from "../../packages/core/src/session/templates.ts";
import {
	createUsageClock,
	readLastUsed,
} from "../../packages/core/src/session/usage.ts";
import {
	sessionStore,
	storage,
} from "../../packages/core/src/storage/index.ts";
import { activateRetention } from "../../scripts/installer/retention.ts";
import { seedEndpoint, seedSession, setSettings } from "../support/records.ts";
import { startTestServer } from "../support/session-server.ts";
import { sendSocketRequest } from "../support/socket-command.ts";

let root: string;
const previous = process.env.BOATHOOK_STATE_DIR;
const week = 7 * 86_400_000;
const policy = { session: { stopIfIdleFor: "10m", deleteIfIdleFor: "7d" } };
const configure = (settings: object) => setSettings(root, settings);

function saveTime({ dir }: { dir: string }, time: string) {
	const store = sessionStore(dir);
	const state = store.read();
	assert(state);
	store.saveUsage(state.revision, time);
}

function claimClock({ dir }: { dir: string }) {
	const store = sessionStore(dir);
	const old = store.read();
	assert(old);
	const revision = store.claim(old.revision);
	return createUsageClock(old.lastUsedAt, (time) =>
		store.saveUsage(revision, time),
	);
}
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "bc-retention-"));
	process.env.BOATHOOK_STATE_DIR = root;
});
afterEach(async () => {
	if (previous === undefined) delete process.env.BOATHOOK_STATE_DIR;
	else process.env.BOATHOOK_STATE_DIR = previous;
	await rm(root, { recursive: true, force: true });
});

async function seed(
	name: string,
	age = week + 1000,
	options: { unlimited?: boolean; profileProbe?: true } = {},
) {
	const paths = sessionPaths(name);
	prepareSessionDirectories(paths);
	seedSession(paths.dir, {
		name,
		config: await resolveConfig(
			{
				plugins: [],
				session: options.unlimited ? {} : { stopIfIdleFor: "10m" },
			},
			root,
			{},
		),
		profileProbe: options.profileProbe,
	});
	saveTime(paths, new Date(Date.now() - age).toISOString());
	await Bun.write(join(paths.profilePath, "sentinel"), "keep");
	return paths;
}

test("deletion waits seven full days from last use and honors a shorter delete-only rule", async () => {
	const recent = await seed("recent", week - 60_000);
	const due = await seed("due", week);
	const unverified = await seed("unverified", week);
	claimClock(unverified);
	await writeRecord(join(unverified.dir, "usage.json"), {
		lastUsedAt: new Date(Date.now() - week).toISOString(),
	});
	await configure(policy);
	await sweepSessions(removeExpiredSession);
	expect(existsSync(recent.dir)).toBe(true);
	expect(existsSync(due.dir)).toBe(false);
	expect(existsSync(unverified.dir)).toBe(true);
	await configure({ session: { deleteIfIdleFor: "3d" } });
	await sweepSessions(removeExpiredSession);
	expect(existsSync(recent.dir)).toBe(false);
});

test("replacing an expired profile starts a new idle interval, a failed replacement preserves the old one", async () => {
	const paths = await seed("old");
	const previous = readLastUsed(paths.dir);
	await expect(reseedSession("old", "missing")).rejects.toMatchObject({
		code: "TEMPLATE_NOT_FOUND",
	});
	expect(readLastUsed(paths.dir)).toEqual(previous);
	expect(await Bun.file(join(paths.profilePath, "sentinel")).text()).toBe(
		"keep",
	);
	const source = join(root, "source");
	await Bun.write(join(source, "sentinel"), "new");
	await editTemplate("saved", (dir) =>
		saveProfileTemplate(dir, "saved", source, "about:blank"),
	);
	const before = Date.now();
	const current = await reseedSession("old", "saved");
	expect(Date.parse(current.lastUsedAt ?? "")).toBeGreaterThanOrEqual(before);
	expect(readLastUsed(paths.dir)).toEqual(current.lastUsedAt);
	expect(sessionStore(paths.dir).read()?.tabs).toBeNull();
	await configure(policy);
	expect(await removeExpiredSession("old")).toBe(false);
	expect(await Bun.file(join(paths.profilePath, "sentinel")).text()).toBe(
		"new",
	);
});

test("a session without an idle timer follows the current global removal policy", async () => {
	const ordinary = await seed("unlimited", week, { unlimited: true });
	for (const settings of [
		{ browser: { args: [] } },
		{ session: {} },
		{ session: { stopIfIdleFor: "1d" } },
	]) {
		await configure(settings);
		expect(await sweepSessions(removeExpiredSession)).toBeUndefined();
		expect(await removeExpiredSession("unlimited")).toBe(false);
		expect(existsSync(ordinary.dir)).toBe(true);
	}
	await configure({ session: { deleteIfIdleFor: "7d" } });
	await sweepSessions(removeExpiredSession);
	expect(existsSync(ordinary.dir)).toBe(false);
});

test("login drafts and profile probes alone do not keep a worker running", async () => {
	await configure(policy);
	const draft = await writeLoginDraft(
		namedId("source"),
		"source",
		undefined,
		"about:blank",
	);
	const login = await seed(draft.loginSession, 0);
	const probe = await seed("probe", week, {
		unlimited: true,
		profileProbe: true,
	});
	expect(await sweepSessions(removeExpiredSession)).toBeUndefined();
	expect(await removeExpiredSession("probe")).toBe(false);
	expect(existsSync(login.dir)).toBe(true);
	expect(existsSync(probe.dir)).toBe(true);
});

test.each([
	"delete-only",
	"earlier",
	"equal",
	"disable-during-close",
	"reuse-during-close",
])("running idle session: %s", async (scenario) => {
	const name = "idle";
	const paths = await seed(name);
	const stopIfIdleFor =
		scenario === "earlier" ? "8d" : scenario === "equal" ? "7d" : undefined;
	await configure({ session: { stopIfIdleFor, deleteIfIdleFor: "7d" } });
	const token = "a".repeat(64);
	const lastUsedAt = readLastUsed(paths.dir);
	const usage = createUsageClock(lastUsedAt, (time) => saveTime(paths, time));
	claimClock(paths);
	expect(readLastUsed(paths.dir)).toBeNull();
	let closed = false;
	const { shutdown } = await startTestServer(
		{
			page: {
				on() {},
				mainFrame: () => ({}),
				url: () => "about:blank",
			} as never,
			context: {} as never,
			config: null,
			token,
		},
		{ socketPath: paths.socketPath, idleTimeoutMs: 0 },
		async () => {
			expect(existsSync(paths.dir)).toBe(true);
			if (scenario === "disable-during-close") await configure({});
			if (scenario === "reuse-during-close") usage.touch();
			await rm(paths.ownerPath);
			closed = true;
		},
		{ usage },
	);
	try {
		const { data } = await sendSocketRequest<{
			data: { id: string; pid: number; socketPath: string };
		}>(paths.socketPath, { cmd: instanceCommand, token });
		await seedEndpoint(paths, data, token);
		await sweepSessions(removeExpiredSession);
		expect(closed).toBe(true);
		expect(existsSync(paths.dir)).toBe(scenario.endsWith("during-close"));
	} finally {
		await shutdown();
	}
});

test("removal skips protected sessions and uncertain ownership or usage", async () => {
	const expired = await seed("expired");
	const recent = await seed("recent", week - 60_000);
	const missing = await seed("missing");
	claimClock(missing);
	const corrupt = await seed("corrupt");
	saveTime(corrupt, "invalid-time");
	const draft = await writeLoginDraft(
		namedId("source"),
		"source",
		undefined,
		"about:blank",
	);
	const login = await seed(draft.loginSession);
	const uncertain = await seed("uncertain");
	await Bun.write(uncertain.ownerPath, "incomplete");
	const unknownOwner = await seed("unknown-owner");
	await symlink("unknown", join(unknownOwner.profilePath, "SingletonLock"));
	const held = await seed("held");
	const active = await seed("active");
	const listener = await openSessionSocket(active.socketPath);
	try {
		await sweepSessions(removeExpiredSession);
		expect(existsSync(expired.dir)).toBe(true);
		await configure(policy);
		await withPathLock(held.lockPath, () =>
			sweepSessions(removeExpiredSession),
		);
		expect(existsSync(expired.dir)).toBe(false);
		for (const paths of [
			recent,
			missing,
			corrupt,
			login,
			uncertain,
			unknownOwner,
			held,
			active,
		]) {
			expect(existsSync(join(paths.profilePath, "sentinel"))).toBe(true);
		}
		expect(Boolean(storage().templates(root).read(namedId("source")))).toBe(
			true,
		);
	} finally {
		listener.close();
	}
	await sweepSessions(removeExpiredSession);
	expect(existsSync(held.dir)).toBe(false);
	expect(existsSync(active.dir)).toBe(false);
});

test("removal rechecks both last use and local consent under the session lock", async () => {
	for (const change of ["reuse", "disable", "opt-out", "reset", "extend"]) {
		await configure({ session: { deleteIfIdleFor: "3d" } });
		const paths = await seed(change, week - 60_000);
		let attempted = false;
		await sweepSessions(async (name) => {
			if (name !== change) return false;
			attempted = true;
			if (change === "reuse") saveTime(paths, new Date().toISOString());
			else if (change === "disable") await configure({});
			else if (change === "opt-out")
				await configure({ session: { stopIfIdleFor: "1d" } });
			else if (change === "reset") await configure({ session: {} });
			else await configure({ session: { deleteIfIdleFor: "30d" } });
			return removeExpiredSession(name);
		});
		expect(attempted).toBe(true);
		expect(existsSync(paths.dir)).toBe(true);
	}
});

async function registerWorker() {
	const settings = storage().settings(root);
	const current = {
		pid: process.pid,
		id: crypto.randomUUID(),
		revision: crypto.randomUUID(),
	};
	settings.saveCleanup({ worker: current });
	return { settings, current };
}

test("a malformed policy pauses removal until repaired without restarting the worker", async () => {
	const paths = await seed("repair");
	const { settings, current } = await registerWorker();
	await configure({ session: { deleteIfIdleFor: "bad" } });
	const pauses: number[] = [];
	await runRetentionWorker(
		current.id,
		() => sweepSessions(removeExpiredSession),
		async (delay) => {
			pauses.push(delay);
			if (pauses.length > 1) throw new Error("worker failed to resume");
			expect(existsSync(paths.dir)).toBe(true);
			await configure(policy);
		},
	);
	expect(pauses).toEqual([60000]);
	expect(existsSync(paths.dir)).toBe(false);
	expect(settings.readCleanup()).not.toHaveProperty("worker");
});

test("a restart between revocation and daemon readiness keeps a single worker alive", async () => {
	const paths = await seed("between");
	await configure(policy);
	await withPathLock(paths.lockPath, async () => {
		claimClock(paths);
		expect(await sweepSessions(removeExpiredSession)).toBeGreaterThan(0);
	});
	expect(readLastUsed(paths.dir)).toBeNull();
	expect(await sweepSessions(removeExpiredSession)).toBeGreaterThan(0);
	expect(readLastUsed(paths.dir)).not.toBeNull();
	expect(existsSync(paths.profilePath)).toBe(true);
});

test("first verified absence starts one full interval across scans, restarts and an inclusive cutoff", async () => {
	const paths = await seed("lost");
	const corrupt = await seed("corrupt");
	saveTime(corrupt, "invalid-time");
	claimClock(paths);
	await writeRecord(join(paths.dir, "usage.json"), {
		lastUsedAt: new Date(0).toISOString(),
	});
	const saved = sessionStore(paths.dir);
	const checkpoint = {
		version: 2 as const,
		activeTabId: "t-a",
		tabs: [{ id: "t-a", url: "about:blank" }],
	};
	const old = saved.read();
	assert(old);
	saved.checkpoint(old.revision, checkpoint);
	await Bun.write(`${paths.logPath}.1`, "history");
	const log = join(root, "cache", "retention.log");
	await Bun.write(log, "global");
	await configure({ session: { deleteIfIdleFor: "unlimited" } });
	await sweepSessions(removeExpiredSession);
	expect(readLastUsed(paths.dir)).toBeNull();
	await configure(policy);
	const start = Date.now();
	try {
		setSystemTime(start);
		await sweepSessions(removeExpiredSession);
		const first = new Date(start).toISOString();
		expect(readLastUsed(paths.dir)).toBe(first);
		expect(readLastUsed(corrupt.dir)).toBe(first);
		setSystemTime(start + week - 1);
		await sweepSessions(removeExpiredSession);
		expect(readLastUsed(paths.dir)).toBe(first);
		expect(saved.read()?.tabs).toEqual(checkpoint);
		expect(await Bun.file(join(paths.profilePath, "sentinel")).text()).toBe(
			"keep",
		);
		setSystemTime(start + week);
		await sweepSessions(removeExpiredSession);
		expect(existsSync(paths.dir)).toBe(false);
		expect(existsSync(corrupt.dir)).toBe(false);
		expect(existsSync(paths.run)).toBe(false);
		expect(existsSync(corrupt.run)).toBe(false);
		expect(await Bun.file(log).text()).toBe("global");
	} finally {
		setSystemTime();
	}
});

test("dead local locks and verified stale registrations can be cleared without signaling a reused PID", async () => {
	await configure(policy);
	const paths = await seed("abandoned");
	claimClock(paths);
	const exited = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
	expect(await exited.exited).toBe(0);
	const lock = join(paths.profilePath, "SingletonLock");
	await symlink(`${hostname()}-${exited.pid}`, lock);
	const socket = join(paths.profilePath, "SingletonSocket");
	const cookie = join(paths.profilePath, "SingletonCookie");
	const sentinel = join(root, "outside");
	await Bun.write(sentinel, "untouched");
	await symlink(sentinel, cookie);
	await symlink(join(root, "absent.sock"), socket);
	const instance = {
		pid: process.pid,
		id: crypto.randomUUID(),
		socketPath: paths.socketPath,
	};
	await seedEndpoint(paths, instance);
	const store = sessionStore(paths.dir);
	store.reserve({
		name: "abandoned",
		ownerPid: exited.pid,
		instance,
	});

	await sweepSessions(removeExpiredSession);
	expect(readLastUsed(paths.dir)).not.toBeNull();
	for (const path of [lock, socket, cookie, paths.ownerPath])
		expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
	expect(store.endpoint()).toBeNull();
	expect(store.reservation()).toBeNull();
	expect(await Bun.file(sentinel).text()).toBe("untouched");
	expect(existsSync(paths.profilePath)).toBe(true);
});

test("a live instance marker, startup, listener or uncertain profile keeps missing activity unclaimed", async () => {
	await configure(policy);
	const paths = await seed("uncertain");
	claimClock(paths);
	const store = sessionStore(paths.dir);
	const lock = join(paths.profilePath, "SingletonLock");
	const id = crypto.randomUUID();
	const proc = Bun.spawn([
		process.execPath,
		"-e",
		"await Bun.sleep(30000)",
		"--",
		"--boathook-daemon",
		instanceArgument(paths.socketPath, id),
		`--user-data-dir=${paths.profilePath}`,
	]);
	const verify = async () => {
		expect(await sweepSessions(removeExpiredSession)).toBeGreaterThan(0);
		expect(readLastUsed(paths.dir)).toBeNull();
		expect(proc.exitCode).toBeNull();
	};
	try {
		await writeRecord(paths.ownerPath, {
			pid: proc.pid,
			id,
		});
		await verify();
		await rm(paths.ownerPath);
		store.reserve({ name: "uncertain", ownerPid: process.pid });
		await verify();
		store.clearReservation();
		const socket = join(paths.profilePath, "SingletonSocket");
		const other = sessionPaths("browser");
		prepareSessionDirectories(other);
		const chrome = await openSessionSocket(other.socketPath);
		try {
			await symlink(other.socketPath, socket);
			await verify();
			await rm(socket);
		} finally {
			chrome.close();
		}
		for (const owner of [
			`${hostname()}-${proc.pid}`,
			"unknown",
			"another-host-2147483647",
		]) {
			await symlink(owner, lock);
			await verify();
			await rm(lock);
		}
		for (const socketPath of [
			paths.socketPath,
			sessionPaths("old").socketPath,
		]) {
			prepareSessionDirectories(sessionPaths("old"));
			const listener = await openSessionSocket(socketPath);
			try {
				await seedEndpoint(paths, {
					pid: process.pid,
					id,
					socketPath,
				});
				await verify();
				store.finishStop(id);
				await rm(paths.ownerPath);
			} finally {
				listener.close();
			}
		}
	} finally {
		proc.kill();
		await proc.exited;
	}
});

test("a scan cannot reclaim a new session with the same name and timestamp", async () => {
	await configure(policy);
	const paths = await seed("reused");
	const saved = readLastUsed(paths.dir);
	let checked = false;
	await sweepSessions(async (name, nomination) => {
		await rm(paths.dir, { recursive: true });
		await seed(name);
		assert(saved);
		saveTime(paths, saved);
		checked = true;
		return removeExpiredSession(name, nomination);
	});
	expect(checked).toBe(true);
	expect(existsSync(paths.profilePath)).toBe(true);
});

test("a newly registered session invalidates an empty scan before the worker exits", async () => {
	await seed("revision");
	const { settings, current } = await registerWorker();
	let scans = 0;
	await runRetentionWorker(current.id, async () => {
		if (++scans === 1)
			settings.saveCleanup({
				worker: { ...current, revision: crypto.randomUUID() },
			});
		return undefined;
	});
	expect(scans).toBe(2);
	expect(settings.readCleanup()).not.toHaveProperty("worker");
});

test("activation drains cleanup, restores the previous owner on failure and rejects stale registrations", async () => {
	await seed("handoff");
	const { settings, current } = await registerWorker();
	const previous = { entry: process.execPath };
	settings.saveCleanup({ ...previous, worker: current });
	const next = import.meta.path;
	await expect(
		activateRetention(next, next, async () => {
			throw new Error("link failed");
		}),
	).rejects.toThrow("link failed");
	expect(settings.readCleanup()).toEqual({ ...previous, worker: current });
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const switched = Promise.withResolvers<void>();
	const steps: string[] = [];
	const worker = runRetentionWorker(
		current.id,
		async () => {
			entered.resolve();
			await finish.promise;
			steps.push("drained");
			return 1;
		},
		() => switched.promise,
	);
	await entered.promise;
	const activation = activateRetention(next, next, async () => {
		steps.push("activate");
	});
	await Bun.sleep(30);
	finish.resolve();
	await activation.finally(switched.resolve);
	await worker;
	expect(steps).toEqual(["drained", "activate"]);
	await configure(policy);
	await scheduleRemoval();
	expect(settings.readCleanup()).not.toHaveProperty("worker");
});

test("failed cleanup startup gets one replacement without replaying the entry switch", async () => {
	await seed("restart");
	await configure(policy);
	const binary = join(root, "worker");
	const attempts = Bun.file(join(root, "attempts"));
	// Wait for the installer to publish the owner, then exit before readiness.
	await Bun.write(
		binary,
		`#!/bin/sh
cat >/dev/null
echo "$2" >> attempts
exit 1
`,
	);
	await chmod(binary, 0o700);
	const warning = spyOn(console, "warn").mockImplementation(() => {});
	const published: string[] = [];
	try {
		await activateRetention(binary, binary, async ({ worker }) => {
			assert(worker);
			published.push(worker.id);
		});
		expect(published).toHaveLength(1);
		const ids = (await attempts.text()).trim().split("\n");
		expect(ids).toHaveLength(2);
		expect(ids[0]).toBe(published[0]);
		expect(ids[1]).not.toBe(ids[0]);
		expect(storage().settings(root).readCleanup()).toMatchObject({
			entry: binary,
			worker: { id: ids[1] },
		});
		expect(warning).toHaveBeenCalledTimes(1);
		expect(warning.mock.calls[0]?.[0]).toContain("retention.log");
	} finally {
		warning.mockRestore();
	}
});

test("missing policy, invalid policy and foreign directories never authorize deletion", async () => {
	const paths = await seed("safe", week - 600_000);
	await configure({ session: { deleteIfIdleFor: "0d" } });
	await expect(sweepSessions(removeExpiredSession)).rejects.toMatchObject({
		code: "INVALID_CONFIG",
	});
	await configure(policy);
	const alias = sessionPaths("alias");
	await symlink(paths.dir, alias.dir, "dir");
	const other = await seed("other");
	const mismatched = readSession(paths.dir);
	assert(mismatched);
	seedSession(other.dir, { ...mismatched, name: "foreign" });
	const names: string[] = [];
	await sweepSessions(async (name) => {
		names.push(name);
		return false;
	});
	expect(names).toEqual([]);
	expect(existsSync(other.dir)).toBe(true);
	expect(existsSync(paths.dir)).toBe(true);
});
