import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
	readdir,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { CommandError } from "@boathook/plugin-sdk";
import {
	parseConfigJson,
	resolveConfig,
} from "../../packages/core/src/config/session.ts";
import {
	openSessionSocket,
	type SessionSocket,
} from "../../packages/core/src/daemon/server.ts";
import {
	instanceCommand,
	serialiseResponse,
	shutdownCommand,
} from "../../packages/core/src/ipc/protocol.ts";
import { jsonResponse } from "../../packages/core/src/ipc/result.ts";
import { instanceArgument } from "../../packages/core/src/runtime/process-identity.ts";
import { withSessionSlot } from "../../packages/core/src/session/admission.ts";
import { exportSessionLogs } from "../../packages/core/src/session/diagnostics.ts";
import {
	listSessions,
	sessionStatus,
} from "../../packages/core/src/session/inspect.ts";
import { withPathLock } from "../../packages/core/src/session/lock.ts";
import {
	prepareSessionDirectories,
	prepareSessionLock,
	reseedStage,
	sessionPaths,
} from "../../packages/core/src/session/paths.ts";
import { readSessionPluginEntries } from "../../packages/core/src/session/plugin-references.ts";
import {
	running,
	sessionRequest,
} from "../../packages/core/src/session/request.ts";
import { sweepSessions } from "../../packages/core/src/session/retention.ts";
import {
	readSession,
	writeRecord,
} from "../../packages/core/src/session/store.ts";
import {
	removeExpiredSession,
	removeSession,
	renameSession,
	reseedSession,
	startSession,
	stopSession,
} from "../../packages/core/src/session/supervisor.ts";
import {
	editTemplate,
	saveProfileTemplate,
} from "../../packages/core/src/session/templates.ts";
import {
	sessionStore,
	storage,
	withStorage,
} from "../../packages/core/src/storage/index.ts";
import { seedEndpoint, seedSession, setSettings } from "../support/records.ts";
import { startTestServer } from "../support/session-server.ts";
import {
	sendSocketRequest,
	socketTestDirectory,
} from "../support/socket-command.ts";

let directory: string;
let previousRoot: string | undefined;
const sockets = new Set<SessionSocket>();

beforeEach(() => {
	directory = socketTestDirectory();
	previousRoot = process.env.BOATHOOK_STATE_DIR;
	process.env.BOATHOOK_STATE_DIR = directory;
});

afterEach(async () => {
	for (const socket of sockets) socket.close();
	sockets.clear();
	if (previousRoot === undefined) delete process.env.BOATHOOK_STATE_DIR;
	else process.env.BOATHOOK_STATE_DIR = previousRoot;
	await rm(directory, { recursive: true, force: true });
});

async function listen(name: string, responsive = true, address?: string) {
	const paths = sessionPaths(name);
	prepareSessionDirectories(paths);
	const config = await resolveConfig(parseConfigJson("{}"));
	seedSession(paths.dir, {
		name,
		config,
	});
	const instance = {
		id: crypto.randomUUID(),
		pid: process.pid,
		socketPath: address ?? paths.socketPath,
	};
	const token = await seedEndpoint(paths, instance);
	expect(JSON.stringify(await Bun.file(paths.ownerPath).json())).not.toContain(
		token,
	);
	const socket = await openSessionSocket(instance.socketPath);
	sockets.add(socket);
	const requests: string[] = [];
	socket.serve(async (line, connection) => {
		requests.push(line);
		if (responsive)
			await connection.send(serialiseResponse(jsonResponse(instance)));
	});
	return {
		pid: instance.pid,
		requests,
		close() {
			socket.close();
			sockets.delete(socket);
		},
	};
}

test.each([
	"s",
	"long-physical-directory-".repeat(3),
])("state directory aliases preserve ownership when the root is initially missing (%s)", async (leaf) => {
	const alias = join(directory, "long-alias-".repeat(8));
	await symlink(directory, alias, "dir");
	process.env.BOATHOOK_STATE_DIR = join(alias, leaf, "state");
	const initial = sessionPaths("active");
	const instance = await listen("active");
	expect(await running(initial)).toMatchObject({ pid: instance.pid });
	process.env.BOATHOOK_STATE_DIR = join(directory, leaf, "state");
	expect(initial.socketPath).toBe(sessionPaths("active").socketPath);
	const dir = await realpath(initial.dir);
	if (leaf === "s") expect(initial.socketPath).toBe(join(dir, "daemon.sock"));
	else
		expect(
			initial.socketPath.startsWith(`/tmp/boathook-${process.getuid?.()}/`),
		).toBe(true);
	expect(initial.ownerPath).toBe(join(initial.dir, "daemon-instance.json"));
	expect((await stat(initial.ownerPath)).mode & 0o777).toBe(0o600);
	expect((await stat(initial.dir)).mode & 0o777).toBe(0o700);
	expect((await readdir(initial.dir)).sort()).toEqual(
		leaf === "s"
			? ["daemon-instance.json", "daemon.sock"]
			: ["daemon-instance.json"],
	);
	expect(initial.lockPath).toBe(
		join(initial.root, "locks", `session-${basename(initial.dir)}.lock`),
	);
	expect(await readdir(initial.root)).not.toContain("run");
	expect(await running(sessionPaths("active"))).toMatchObject({
		pid: instance.pid,
	});
	expect(await sessionStatus("active")).toMatchObject({
		state: "running",
		pid: instance.pid,
	});
	await expect(renameSession("active", "renamed")).rejects.toMatchObject({
		code: "SESSION_BUSY",
	});
	await expect(removeSession("active")).rejects.toMatchObject({
		code: "SESSION_BUSY",
	});
});

test("a reservation is visible before a session directory or record exists", async () => {
	const paths = sessionPaths("pending");
	await withPathLock(prepareSessionLock(paths), () =>
		withSessionSlot(paths, "pending", false, async () => {
			await expect(stat(paths.dir)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await listSessions(false)).toEqual([
				{ name: "pending", state: "starting", lastUsedAt: null },
			]);
			setSettings(directory, { session: { maxConcurrentInstances: 1 } });
			const next = sessionPaths("next");
			await expect(
				withPathLock(prepareSessionLock(next), () =>
					withSessionSlot(next, "next", false, async () => {}),
				),
			).rejects.toMatchObject({ code: "SESSION_LIMIT_REACHED" });
		}),
	);
	expect(await listSessions(false)).toEqual([]);
});

test("rename and removal clear runtime files without replacing the name locks", async () => {
	const old = sessionPaths("old");
	prepareSessionDirectories(old);
	seedSession(old.dir, { name: "old", config: await resolveConfig({}) });
	const lock = await withPathLock(old.lockPath, () => stat(old.lockPath));
	await renameSession("old", "new");
	expect((await stat(old.lockPath)).ino).toBe(lock.ino);
	await expect(stat(old.dir)).rejects.toMatchObject({ code: "ENOENT" });
	const next = sessionPaths("new");
	prepareSessionDirectories(next);
	const nextLock = await stat(next.lockPath);
	await removeSession("new");
	await expect(stat(next.dir)).rejects.toMatchObject({ code: "ENOENT" });
	expect(sessionStore(next.dir).endpoint()).toBeNull();
	expect((await stat(next.lockPath)).ino).toBe(nextLock.ino);
});

test("a linked session directory cannot redirect a command to another session", async () => {
	const live = await listen("live");
	const stopped = sessionPaths("stopped");
	seedSession(stopped.dir, {
		name: "stopped",
		config: await resolveConfig({}),
	});
	await rm(stopped.dir, { recursive: true });
	await symlink(sessionPaths("live").dir, stopped.dir, "dir");
	await expect(
		sessionRequest("stopped", { command: "title" }),
	).rejects.toMatchObject({
		code: "SESSION_BUSY",
	});
	expect(live.requests).toEqual([]);
});

test("an unresponsive session is listed as unknown alongside confirmed sessions", async () => {
	await listen("live");
	await listen("unresponsive", false);
	const [sessions, running, unresponsive] = await Promise.all([
		listSessions(false),
		listSessions(true),
		sessionStatus("unresponsive").catch((error: unknown) => error),
	]);
	expect(unresponsive).toMatchObject({ code: "SESSION_BUSY" });
	expect(sessions.map(({ name, state }) => [name, state])).toEqual([
		["live", "running"],
		["unresponsive", "unknown"],
	]);
	expect(running.map(({ name }) => name)).toEqual(["live"]);
}, 10_000);

test("a symlink used as the state root cannot modify a running profile", async () => {
	const root = join(directory, "state");
	const alias = join(directory, "alias");
	process.env.BOATHOOK_STATE_DIR = root;
	const instance = await listen("active");
	await symlink(root, alias, "dir");
	process.env.BOATHOOK_STATE_DIR = alias;
	await expect(sessionStatus("active")).rejects.toMatchObject({
		code: "STORAGE_UNAVAILABLE",
	});
	await expect(running(sessionPaths("active"))).rejects.toMatchObject({
		code: "STORAGE_UNAVAILABLE",
	});
	expect(instance.requests).toHaveLength(0);
	await expect(removeSession("active")).rejects.toThrow(
		"Unsafe boathook directory",
	);
	process.env.BOATHOOK_STATE_DIR = root;
	expect(await running(sessionPaths("active"))).toMatchObject({
		pid: instance.pid,
	});
});

test("a live recorded address retains ownership until its listener exits", async () => {
	const name = "original";
	const listener = await listen(name, true, join(directory, "previous.sock"));
	for (const operation of [
		() => sessionStatus(name),
		() => sessionRequest(name, { command: "title" }),
		() => startSession(name, {}),
		() => stopSession(name),
		() => renameSession(name, "renamed"),
		() => removeSession(name),
		() => reseedSession(name, "template"),
	]) {
		await expect(operation()).rejects.toMatchObject({ code: "SESSION_BUSY" });
	}
	expect(listener.requests).toEqual([]);
	listener.close();
	expect(await sessionStatus(name)).toMatchObject({ state: "stopped" });
	expect(await renameSession(name, "renamed")).toMatchObject({
		name: "renamed",
		state: "stopped",
	});
});

test("idle inventory uses the daemon snapshot while running and follows stopped sessions through rename", async () => {
	const paths = sessionPaths("clock");
	prepareSessionDirectories(paths);
	const store = seedSession(paths.dir, {
		name: "clock",
		config: await resolveConfig(parseConfigJson("{}")),
	});
	expect((await sessionStatus("clock")).lastUsedAt).toBeNull();
	expect(await listSessions(false, 60000)).toEqual([]);
	const lastUsedAt = "2019-12-31T23:59:59.999Z";
	const saved = store.read();
	if (!saved) throw Error("missing seed");
	store.saveUsage(saved.revision, lastUsedAt);
	expect((await listSessions(false, 60000)).map((s) => s.name)).toEqual([
		"clock",
	]);
	expect(await listSessions(true, 60000)).toEqual([]);
	await renameSession("clock", "renamed");
	expect((await sessionStatus("renamed")).lastUsedAt).toBe(lastUsedAt);
	const active = await listen("renamed");
	expect(await listSessions(false, 60000)).toEqual([]);
	active.close();
});

test("inventory isolates corrupt records while plugin collection requires a complete inventory", async () => {
	await listen("healthy");
	const broken = sessionPaths("broken");
	prepareSessionDirectories(broken);
	const healthy = readSession(sessionPaths("healthy").dir);
	if (!healthy) throw Error("missing seed");
	// Damage one saved record, leaving other rows in the shared database intact.
	seedSession(broken.dir, {
		name: "broken",
		config: { ...healthy.config, revision: null as never },
	});
	const sessions = await listSessions(false);
	expect(sessions).toHaveLength(2);
	expect(sessions).toContainEqual(
		expect.objectContaining({ name: "healthy", state: "running" }),
	);
	expect(sessions).toContainEqual(
		expect.objectContaining({
			state: "unknown",
			lastUsedAt: null,
			issue: "SESSION_RECORD_UNREADABLE",
		}),
	);
	expect((await listSessions(true)).map((s) => s.name)).toEqual(["healthy"]);
	await expect(readSessionPluginEntries()).rejects.toThrow();
	seedSession(broken.dir, { ...healthy, name: "wrong-directory" });
	expect(
		(await listSessions(false)).filter((s) => s.state === "running"),
	).toHaveLength(1);
	await expect(readSessionPluginEntries()).rejects.toThrow();
});

test("a malformed startup reservation does not hide other sessions", async () => {
	await listen("healthy");
	const broken = sessionPaths("broken");
	prepareSessionDirectories(broken);
	sessionStore(broken.dir).reserve({ name: 123 as never });
	const sessions = await listSessions(false);
	expect(sessions.map((s) => s.state).sort()).toEqual(["running", "unknown"]);
});

test("offline diagnostics isolate rotations, redact free text and preserve corrupt session records", async () => {
	const paths = sessionPaths("logs");
	prepareSessionDirectories(paths);
	await symlink(paths.dir, paths.ownerPath, "dir");
	const output = join(directory, "events.zip");
	const commands = new Set(["run-code"]);
	const identity = {
		ts: new Date().toISOString(),
		instanceId: crypto.randomUUID(),
	};
	const trace = { ...identity, traceId: crypto.randomUUID(), cmd: "run-code" };
	const start = { ...trace, event: "executing" };
	const last = { ...trace, event: "response", durationMs: 32, ok: false };
	const path = sessionStore(paths.dir).location;
	await writeFile(path, "broken-private", { mode: 0o600 });
	await Bun.write(
		`${paths.logPath}.3`,
		`[INFO] private ${JSON.stringify({ ...start, message: "private", url: "https://private", args: ["private"] })}`,
	);
	const other = join(directory, "other.log");
	await Bun.write(other, JSON.stringify({ ...identity, event: "watchdog" }));
	await symlink(other, `${paths.logPath}.2`);
	await Bun.write(
		`${paths.logPath}.1`,
		[
			"{broken",
			JSON.stringify({ ...start, cmd: "private" }),
			JSON.stringify({ ...start, traceId: "private" }),
		].join("\n"),
	);
	await Bun.write(
		paths.logPath,
		JSON.stringify({ ...last, error: "private", config: { token: "private" } }),
	);
	const result = await exportSessionLogs("logs", output, commands);
	expect(result).toMatchObject({
		files: 3,
		events: 2,
		skippedFiles: 1,
		omittedLines: 3,
	});
	expect((await stat(output)).mode & 0o777).toBe(0o600);
	const files = await new Bun.Archive(await Bun.file(output).bytes()).files();
	expect([...files.keys()].sort()).toEqual(["events.jsonl", "summary.json"]);
	const lines = await files.get("events.jsonl")?.text();
	expect(
		lines
			?.trim()
			.split("\n")
			.map((line) => JSON.parse(line)),
	).toEqual([start, last]);
	expect(await files.get("summary.json")?.text()).not.toContain("private");
	await expect(
		exportSessionLogs("logs", output, commands),
	).rejects.toMatchObject({ code: "OUTPUT_EXISTS" });
	expect(await Bun.file(path).text()).toBe("broken-private");
});

test("missing sessions, non-events and symlinked directories cannot produce a report", async () => {
	const paths = sessionPaths("absent");
	const out = join(directory, "missing.zip");
	const check = () =>
		expect(exportSessionLogs("absent", out, new Set())).rejects.toMatchObject({
			code: "NO_SESSION_LOGS",
		});
	await check();
	prepareSessionDirectories(paths);
	await Bun.write(paths.logPath, "sensitive text");
	await check();
	const other = sessionPaths("other");
	prepareSessionDirectories(other);
	await Bun.write(
		other.logPath,
		JSON.stringify({
			ts: new Date().toISOString(),
			instanceId: crypto.randomUUID(),
			event: "watchdog",
		}),
	);
	await rm(paths.dir, { recursive: true });
	await symlink(other.dir, paths.dir);
	await check();
	expect(await Bun.file(out).exists()).toBe(false);
});

test("reopening a saved session with a missing profile cannot claim it or create a blank profile", async () => {
	const paths = sessionPaths("lost-profile");
	const store = seedSession(paths.dir, {
		name: "lost-profile",
		config: await resolveConfig({}),
	});
	const before = store.read();
	await expect(startSession("lost-profile", {})).rejects.toMatchObject({
		code: "SESSION_RECORD_UNREADABLE",
	});
	expect(store.read()).toEqual(before);
	expect(store.reservation()).toBeNull();
	expect(store.endpoint()).toBeNull();
	await expect(stat(paths.profilePath)).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test("a list checks the shared database once and isolates invalid persisted JSON", async () => {
	const config = await resolveConfig({});
	for (const name of ["one", "two", "bad"])
		seedSession(sessionPaths(name).dir, { name, config });
	{
		using db = new Database(sessionStore(sessionPaths("bad").dir).location);
		db.run("UPDATE sessions SET config='{' WHERE name='bad'");
	}
	const query = spyOn(Database.prototype, "query");
	try {
		const result = await listSessions(false);
		expect(result.map((s) => s.state).sort()).toEqual([
			"stopped",
			"stopped",
			"unknown",
		]);
		expect(result.find((s) => s.state === "unknown")).toMatchObject({
			issue: "SESSION_RECORD_UNREADABLE",
		});
		expect(
			query.mock.calls.filter(([sql]) => sql.includes("quick_check")),
		).toHaveLength(1);
	} finally {
		query.mockRestore();
	}
});

test("an existing profile without its saved record cannot be started as a new session", async () => {
	const paths = sessionPaths("orphan");
	prepareSessionDirectories(paths);
	const marker = join(paths.profilePath, "marker");
	await Bun.write(marker, "keep");
	await withPathLock(paths.lockPath, async () => {
		sessionStore(paths.dir).reserve({
			name: "orphan",
			ownerPid: process.pid,
		});
		expect(await sessionStatus("orphan")).toMatchObject({
			state: "starting",
			lastUsedAt: null,
		});
	});
	sessionStore(paths.dir).clearReservation();
	await expect(startSession("orphan", {})).rejects.toMatchObject({
		code: "SESSION_RECORD_UNREADABLE",
	});
	await expect(sessionStatus("orphan")).rejects.toMatchObject({
		code: "SESSION_RECORD_UNREADABLE",
	});
	expect(await listSessions(false)).toMatchObject([
		{ state: "unknown", issue: "SESSION_RECORD_UNREADABLE" },
	]);
	expect(sessionStore(paths.dir).read()).toBeNull();
	expect(await Bun.file(marker).text()).toBe("keep");
});

test("a temporarily busy store does not trigger recovery or stop the daemon", async () => {
	const active = await listen("busy");
	const current = storage();
	await withStorage(
		{
			...current,
			sessionInventory(root) {
				return {
					...current.sessionInventory(root),
					get() {
						throw new CommandError("STORAGE_BUSY", "busy", 3);
					},
				};
			},
			session(root, key) {
				return {
					...current.session(root, key),
					read() {
						throw new CommandError("STORAGE_BUSY", "busy", 3);
					},
				};
			},
		},
		async () => {
			await expect(stopSession("busy")).rejects.toMatchObject({
				code: "STORAGE_BUSY",
				exitCode: 3,
			});
			expect(await listSessions(false)).toMatchObject([
				{ state: "unknown", issue: "STORAGE_BUSY" },
			]);
		},
	);
	expect(active.requests).toHaveLength(0);
	expect(await sessionStatus("busy")).toMatchObject({ state: "running" });
});

test("an explicit stop of a damaged session verifies its live socket and skips checkpoint writes", async () => {
	const paths = sessionPaths("damaged");
	prepareSessionDirectories(paths);
	const token = "a".repeat(64);
	const store = seedSession(paths.dir, {
		name: "damaged",
		config: { ...(await resolveConfig({})), revision: null as never },
	});
	const previous = join(paths.profilePath, "marker");
	await Bun.write(previous, "keep");
	let closed = false;
	let writes = 0;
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
			closed = true;
		},
		{
			checkpoint() {
				writes++;
			},
			usage: {
				lastUsedAt: null,
				touch() {},
				save() {
					writes++;
				},
			},
		},
	);
	try {
		const request = (cmd: string, input?: object) =>
			sendSocketRequest<{
				data: { id: string; socketPath: string; pid: number };
			}>(paths.socketPath, { cmd, token, input });
		const { data } = await request(instanceCommand);
		const staleId = crypto.randomUUID();
		await seedEndpoint(paths, { ...data, id: staleId }, token);
		await expect(stopSession("damaged")).rejects.toMatchObject({
			code: "SESSION_BUSY",
		});
		expect(
			await request(shutdownCommand, { id: staleId, retainCheckpoint: true }),
		).toMatchObject({ code: "COMMAND_NOT_STARTED" });
		expect(closed).toBe(false);
		await seedEndpoint(paths, data, token);
		const before = store.read();
		expect(await stopSession("damaged")).toMatchObject({
			state: "stopped",
			checkpoint: "retained",
			issue: "SESSION_RECORD_UNREADABLE",
		});
		expect(closed).toBe(true);
		expect(writes).toBe(0);

		expect(await Bun.file(paths.ownerPath).exists()).toBe(false);
		expect(await Bun.file(previous).text()).toBe("keep");
		expect(store.read()).toEqual(before);
	} finally {
		await shutdown();
	}
});

test("failed rename and reseed compensate profile changes while preserving tabs and expiry", async () => {
	const paths = sessionPaths("original");
	prepareSessionDirectories(paths);
	const marker = join(paths.profilePath, "marker");
	await Bun.write(marker, "old");
	const store = seedSession(
		paths.dir,
		{ name: "original", config: await resolveConfig({}) },
		{
			version: 2,
			tabs: [{ id: "t-start", url: "https://example.com/" }],
			activeTabId: "t-start",
		},
	);
	const seeded = store.read();
	if (!seeded) throw Error("missing seed");
	store.saveUsage(seeded.revision, "2025-01-01T00:00:00.000Z");
	const before = store.read();
	const source = join(directory, "source");
	await Bun.write(join(source, "marker"), "new");
	await editTemplate("saved", (dir) =>
		saveProfileTemplate(dir, "saved", source, "about:blank"),
	);
	const current = storage();
	await withStorage(
		{
			...current,
			session(root, key) {
				return {
					...current.session(root, key),
					rename() {
						throw Error("rename rejected");
					},
					reset() {
						throw Error("reset rejected");
					},
				};
			},
		},
		async () => {
			await expect(renameSession("original", "moved")).rejects.toThrow(
				"rename rejected",
			);
			expect(store.read()).toEqual(before);
			expect(sessionStore(sessionPaths("moved").dir).read()).toBeNull();
			await expect(reseedSession("original", "saved")).rejects.toThrow(
				"reset rejected",
			);
		},
	);
	const restored = store.read();
	if (!before || !restored) throw Error("missing session after rollback");
	expect(restored.revision).not.toBe(before.revision);
	expect(restored).toEqual({ ...before, revision: restored.revision });
	expect(await Bun.file(marker).text()).toBe("old");
	expect(await readdir(paths.dir)).not.toContain(".reseed");
	const updated = await reseedSession("original", "saved");
	expect(updated.activeUrl).toBeUndefined();
	expect(store.read()).toMatchObject({
		tabs: null,
		lastUsedAt: updated.lastUsedAt,
		record: { template: "saved" },
	});
	expect(await Bun.file(marker).text()).toBe("new");
});

test("without a socket a damaged session can stop only the daemon carrying its marker", async () => {
	const paths = sessionPaths("marked");
	prepareSessionDirectories(paths);
	await writeFile(sessionStore(paths.dir).location, "damaged", {
		mode: 0o600,
	});
	const id = crypto.randomUUID();
	const child = Bun.spawn([
		process.execPath,
		"-e",
		"await Bun.sleep(30000)",
		"--",
		"--boathook-daemon",
		instanceArgument(paths.socketPath, id),
	]);
	try {
		const marker = { pid: child.pid, id };
		await writeRecord(paths.ownerPath, {
			...marker,
			id: crypto.randomUUID(),
		});
		await expect(stopSession("marked")).rejects.toMatchObject({
			code: "STORAGE_UNAVAILABLE",
		});
		expect(child.exitCode).toBeNull();
		await writeRecord(paths.ownerPath, marker);
		expect(await stopSession("marked")).toMatchObject({
			state: "stopped",
			checkpoint: "retained",
		});
		await child.exited;
		expect(child.signalCode).toBe("SIGUSR2");
		expect(await Bun.file(sessionStore(paths.dir).location).text()).toBe(
			"damaged",
		);
	} finally {
		if (child.exitCode === null && !child.signalCode) child.kill();
		await child.exited;
	}
});

test("an interrupted profile swap preserves both profiles and blocks launch and expiry", async () => {
	const paths = sessionPaths("interrupted");
	prepareSessionDirectories(paths);
	const store = seedSession(paths.dir, {
		name: "interrupted",
		config: await resolveConfig({}),
	});
	const before = store.read();
	if (!before) throw Error("missing seed");
	store.saveUsage(before.revision, "2024-01-01T00:00:00.000Z");
	const previous = join(reseedStage(paths.dir), "previous-profile", "marker");
	const active = join(paths.profilePath, "marker");
	await Bun.write(previous, "old");
	await Bun.write(active, "new");
	setSettings(directory, { session: { deleteIfIdleFor: "1d" } });
	await expect(startSession("interrupted", {})).rejects.toMatchObject({
		code: "SESSION_BUSY",
	});
	expect(await listSessions(false)).toMatchObject([
		{ state: "unknown", issue: "SESSION_BUSY" },
	]);
	expect(await sweepSessions(removeExpiredSession)).toBeGreaterThan(0);
	expect(await Bun.file(previous).text()).toBe("old");
	expect(await Bun.file(active).text()).toBe("new");
});

test("an invalid tab checkpoint cannot be overwritten by a fresh launch or rename", async () => {
	const paths = sessionPaths("broken-tabs");
	prepareSessionDirectories(paths);
	await Bun.write(join(paths.profilePath, "fixture"), "keep");
	const store = seedSession(
		paths.dir,
		{ name: "broken-tabs", config: await resolveConfig({}) },
		{
			version: 2,
			tabs: [],
			activeTabId: "t-missing",
		},
	);
	const saved = store.read();
	await expect(startSession("broken-tabs", {})).rejects.toMatchObject({
		code: "SESSION_RECORD_UNREADABLE",
	});
	await expect(renameSession("broken-tabs", "moved")).rejects.toMatchObject({
		code: "SESSION_RECORD_UNREADABLE",
	});
	expect(store.read()).toEqual(saved);
	expect(sessionStore(sessionPaths("moved").dir).read()).toBeNull();
});

test("an interrupted rename cannot silently recreate an empty profile under the old name", async () => {
	const old = sessionPaths("old");
	const next = sessionPaths("new");
	prepareSessionDirectories(old);
	seedSession(old.dir, { name: "old", config: await resolveConfig({}) });
	await Bun.write(join(old.profilePath, "sentinel"), "kept");
	await rename(old.dir, next.dir);
	await expect(removeSession("old")).rejects.toMatchObject({
		code: "SESSION_RECORD_UNREADABLE",
	});
	await expect(renameSession("old", "third")).rejects.toMatchObject({
		code: "SESSION_RECORD_UNREADABLE",
	});
	expect((await listSessions(false)).map((s) => s.state)).toEqual([
		"unknown",
		"unknown",
	]);
	for (const name of ["old", "new"])
		await expect(startSession(name, {})).rejects.toMatchObject({
			code: "SESSION_RECORD_UNREADABLE",
		});
	expect(await Bun.file(join(next.profilePath, "sentinel")).text()).toBe(
		"kept",
	);
	expect(sessionStore(old.dir).read()?.record).toMatchObject({ name: "old" });
	expect(sessionStore(next.dir).read()).toBeNull();
});

test("a linked artifacts folder cannot redirect captures outside the session", async () => {
	const paths = sessionPaths("linked-artifacts");
	prepareSessionDirectories(paths);
	await symlink(directory, paths.artifactsPath, "dir");
	expect(() => prepareSessionDirectories(paths)).toThrow(
		"Unsafe boathook directory",
	);
});
