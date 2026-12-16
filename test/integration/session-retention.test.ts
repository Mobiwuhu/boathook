import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../../packages/core/src/config/session.ts";
import { openSessionSocket } from "../../packages/core/src/daemon/server.ts";
import { withPathLock } from "../../packages/core/src/session/lock.ts";
import {
	namedId,
	prepareSessionDirectories,
	sessionPaths,
} from "../../packages/core/src/session/paths.ts";
import { sweepSessions } from "../../packages/core/src/session/retention.ts";
import { writeRecord } from "../../packages/core/src/session/store.ts";
import { removeExpiredSession } from "../../packages/core/src/session/supervisor.ts";
import { writeLoginDraft } from "../../packages/core/src/session/templates.ts";

let root: string;
const previous = process.env.BOATHOOK_STATE_DIR;
const week = 7 * 86_400_000;
const policy = { session: { stopAfter: "10m", removeAfter: "7d" } };
const configure = (settings: object) =>
	writeRecord(join(root, "config.json"), settings);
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
	options: { idleTimeout?: number; profileProbe?: true } = {},
) {
	const paths = sessionPaths(name);
	prepareSessionDirectories(paths);
	await writeRecord(paths.sessionPath, {
		name,
		headed: false,
		config: await resolveConfig({ plugins: [] }),
		idleTimeout: 600,
		...options,
	});
	await writeRecord(paths.usagePath, {
		lastUsedAt: new Date(Date.now() - age).toISOString(),
	});
	await Bun.write(join(paths.profilePath, "sentinel"), "keep");
	return paths;
}

test("default removal waits seven full days from last use and honors an explicit override", async () => {
	const recent = await seed("recent", week - 60_000);
	const due = await seed("due", week);
	await configure({ session: {} });
	await sweepSessions(removeExpiredSession);
	expect(existsSync(recent.dir)).toBe(true);
	expect(existsSync(due.dir)).toBe(false);
	await configure({ session: { removeAfter: "3d" } });
	await sweepSessions(removeExpiredSession);
	expect(existsSync(recent.dir)).toBe(false);
});

test("a session without an idle timer follows the current global removal policy", async () => {
	const ordinary = await seed("unlimited", week, { idleTimeout: 0 });
	await configure({ browser: { chrome: { args: [] } } });
	expect(await sweepSessions(removeExpiredSession)).toBeUndefined();
	expect(await removeExpiredSession("unlimited")).toBe(false);
	expect(existsSync(ordinary.dir)).toBe(true);
	await configure({ session: {} });
	await sweepSessions(removeExpiredSession);
	expect(existsSync(ordinary.dir)).toBe(false);
});

test("login drafts and profile probes alone do not keep a worker running", async () => {
	await configure(policy);
	const draft = await writeLoginDraft(
		join(root, "templates", namedId("source")),
		"source",
		undefined,
		"about:blank",
	);
	const login = await seed(draft.loginSession, 0);
	const probe = await seed("probe", week, {
		idleTimeout: 0,
		profileProbe: true,
	});
	expect(await sweepSessions(removeExpiredSession)).toBeUndefined();
	expect(await removeExpiredSession("probe")).toBe(false);
	expect(existsSync(login.dir)).toBe(true);
	expect(existsSync(probe.dir)).toBe(true);
});

test("only stopped, expired ordinary sessions in the configured root are removed", async () => {
	const expired = await seed("expired");
	const recent = await seed("recent", week - 60_000);
	const missing = await seed("missing");
	await rm(missing.usagePath);
	const corrupt = await seed("corrupt");
	await Bun.write(corrupt.usagePath, "not json");
	const draft = await writeLoginDraft(
		join(root, "templates", namedId("source")),
		"source",
		undefined,
		"about:blank",
	);
	const login = await seed(draft.loginSession);
	const uncertain = await seed("uncertain");
	await Bun.write(uncertain.tokenPath, "incomplete");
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
		expect(
			existsSync(join(root, "templates", namedId("source"), "current.json")),
		).toBe(true);
	} finally {
		listener.close();
	}
	await sweepSessions(removeExpiredSession);
	expect(existsSync(held.dir)).toBe(false);
	expect(existsSync(active.dir)).toBe(false);
});

test("removal rechecks both last use and local consent under the session lock", async () => {
	for (const change of ["reuse", "disable", "opt-out", "reset", "extend"]) {
		await configure({ session: { removeAfter: "3d" } });
		const paths = await seed(change, week - 60_000);
		let attempted = false;
		await sweepSessions(async (name) => {
			if (name !== change) return false;
			attempted = true;
			if (change === "reuse")
				await writeRecord(paths.usagePath, {
					lastUsedAt: new Date().toISOString(),
				});
			else if (change === "disable") await configure({});
			else if (change === "opt-out")
				await configure({ session: { removeAfter: false } });
			else if (change === "reset") await configure({ session: {} });
			else await configure({ session: { removeAfter: "30d" } });
			return removeExpiredSession(name);
		});
		expect(attempted).toBe(true);
		expect(existsSync(paths.dir)).toBe(true);
	}
});

test("missing policy, invalid policy and foreign directories never authorize deletion", async () => {
	const paths = await seed("safe", week - 600_000);
	await configure({ session: { removeAfter: "0d" } });
	await expect(sweepSessions(removeExpiredSession)).rejects.toMatchObject({
		code: "INVALID_CONFIG",
	});
	await configure(policy);
	const alias = sessionPaths("alias");
	await symlink(paths.dir, alias.dir, "dir");
	const other = await seed("other");
	await writeRecord(
		other.sessionPath,
		await Bun.file(paths.sessionPath).json(),
	);
	const names: string[] = [];
	await sweepSessions(async (name) => {
		names.push(name);
		return false;
	});
	expect(names).toEqual([]);
	expect(existsSync(other.dir)).toBe(true);
	expect(existsSync(paths.dir)).toBe(true);
});
