import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTimeout } from "../../packages/core/src/runtime/timeout.ts";
import {
	isPathLocked,
	withPathLock,
} from "../../packages/core/src/session/lock.ts";

test("a paused process keeps its lock and its death releases it without changing the inode", async () => {
	const directory = await mkdtemp(join(tmpdir(), "bc-lock-"));
	const path = join(directory, "writer.lock");
	const lockModule = new URL(
		"../../packages/core/src/session/lock.ts",
		import.meta.url,
	);
	const descendant = Promise.withResolvers<number>();
	const script = `
		const { withPathLock } = await import(process.argv[1]);
		await withPathLock(process.argv[2], async () => {
			const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
			process.send(child.pid);
			await child.exited;
		});
	`;
	const holder = Bun.spawn(
		[process.execPath, "-e", script, lockModule.href, path],
		{
			ipc: (pid: number) => descendant.resolve(pid),
			stdout: "ignore",
			stderr: "inherit",
		},
	);
	let childPid: number | undefined;
	try {
		childPid = await withTimeout(() => descendant.promise, 3_000);
		holder.kill("SIGSTOP");
		const before = await stat(path);
		const stale = new Date(Date.now() - 60_000);
		await utimes(path, stale, stale);
		expect(await isPathLocked(path)).toBe(true);
		await expect(withPathLock(path, async () => {}, 50)).rejects.toMatchObject({
			code: "SESSION_BUSY",
		});
		holder.kill("SIGKILL");
		await holder.exited;
		// The spawned child is still alive. It must not inherit the descriptor.
		expect(process.kill(childPid, 0)).toBe(true);
		expect(await isPathLocked(path)).toBe(false);
		await withPathLock(
			path,
			async () => {
				expect((await stat(path)).ino).toBe(before.ino);
			},
			0,
		);
	} finally {
		if (holder.exitCode === null) holder.kill("SIGKILL");
		await holder.exited;
		if (childPid) process.kill(childPid, "SIGKILL");
		await rm(directory, { recursive: true, force: true });
	}
});
