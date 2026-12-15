import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
	parseConfigJson,
	resolveConfig,
} from "../../packages/core/src/config/session.ts";
import {
	openSessionSocket,
	type SessionSocket,
} from "../../packages/core/src/daemon/server.ts";
import { generateToken } from "../../packages/core/src/ipc/auth.ts";
import { serialiseResponse } from "../../packages/core/src/ipc/protocol.ts";
import { jsonResponse } from "../../packages/core/src/ipc/result.ts";
import {
	prepareSessionDirectories,
	sessionPaths,
} from "../../packages/core/src/session/paths.ts";
import { sessionRequest } from "../../packages/core/src/session/request.ts";
import { writeRecord } from "../../packages/core/src/session/store.ts";
import {
	listSessions,
	removeSession,
	renameSession,
	reseedSession,
	sessionStatus,
	startSession,
	stopSession,
} from "../../packages/core/src/session/supervisor.ts";
import { socketTestDirectory } from "../support/socket-command.ts";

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
	await writeRecord(paths.sessionPath, {
		name,
		config,
		headed: false,
		idleTimeout: 0,
	});
	const instance = {
		id: crypto.randomUUID(),
		pid: process.pid,
		socketPath: address ?? paths.socketPath,
	};
	await writeRecord(paths.processPath, instance);
	generateToken(paths.tokenPath);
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
	const instance = await listen("active");
	process.env.BOATHOOK_STATE_DIR = join(directory, leaf, "state");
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
	expect(await sessionStatus("active")).toMatchObject({
		state: "running",
		pid: instance.pid,
	});
	await expect(removeSession("active")).rejects.toThrow(
		"Unsafe boathook directory",
	);
});

test("a live recorded address retains ownership until its listener exits", async () => {
	const name = "original";
	const listener = await listen(name, true, join(directory, "previous.sock"));
	for (const operation of [
		() => sessionStatus(name),
		() => sessionRequest(name, { cmd: "title", args: [] }),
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
	await writeRecord(paths.sessionPath, {
		name: "clock",
		config: await resolveConfig(parseConfigJson("{}")),
		headed: false,
		idleTimeout: 60,
	});
	expect((await sessionStatus("clock")).lastUsedAt).toBeNull();
	expect(await listSessions(false, 60000)).toEqual([]);
	const lastUsedAt = "2019-12-31T23:59:59.999Z";
	await writeRecord(paths.usagePath, { lastUsedAt });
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
