import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeSync, fstatSync, writeSync } from "node:fs";
import {
	chmod,
	mkdtemp,
	readdir,
	rm,
	stat,
	symlink,
	truncate,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	openProcessLog,
	rotateProcessLog,
} from "../../packages/core/src/session/log.ts";

let dir: string;
const limit = 10 * 1024 * 1024;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "bh-log-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test("reopening includes the existing file, keeps three private archives and captures shutdown writes", async () => {
	const log = join(dir, "daemon.log");
	await Bun.write(log, "old");
	await chmod(log, 0o644);
	await truncate(log, limit);
	for (let i = 1; i <= 4; i++) {
		const fd = openProcessLog(log);
		try {
			const finish = await rotateProcessLog(log, [fd]);
			expect(fstatSync(fd).size).toBe(0);
			writeSync(fd, String(i));
			await truncate(log, limit);
			await finish();
			writeSync(fd, "tail");
			if (i < 4) await truncate(log, 0);
		} finally {
			closeSync(fd);
		}
	}
	expect((await readdir(dir)).sort()).toEqual([
		"daemon.log",
		"daemon.log.1",
		"daemon.log.2",
		"daemon.log.3",
	]);
	for (let i = 1; i <= 3; i++) {
		const file = `${log}.${i}`;
		expect(await Bun.file(file).slice(0, 1).text()).toBe(String(5 - i));
		expect((await stat(file)).mode & 0o777).toBe(0o600);
	}
	expect(await Bun.file(log).text()).toBe("tail");
	expect((await stat(log)).mode & 0o777).toBe(0o600);
});

test("rotation failure retains the open descriptor and does not follow a link", async () => {
	const log = join(dir, "retention.log");
	const target = join(dir, "unrelated");
	await Bun.write(target, "untouched");
	await symlink(target, log);
	const fallback = openProcessLog(log);
	writeSync(fallback, "dropped");
	closeSync(fallback);
	await rm(log);
	await symlink(target, `${log}.1`);
	const fd = openProcessLog(log);
	try {
		await truncate(log, limit);
		const finish = await rotateProcessLog(log, [fd]);
		writeSync(fd, "continued");
		expect((await stat(log)).size).toBe(limit + 9);
		await rm(`${log}.1`);
		await finish();
		writeSync(fd, "recovered");
		expect(await Bun.file(`${log}.1`).slice(limit).text()).toBe("continued");
		expect(await Bun.file(log).text()).toBe("recovered");
		expect(await Bun.file(target).text()).toBe("untouched");
	} finally {
		closeSync(fd);
	}
});

test("a running child switches both inherited streams without losing concurrent writes", async () => {
	const log = join(dir, "daemon.log");
	const fd = openProcessLog(log);
	try {
		const module = join(
			import.meta.dir,
			"../../packages/core/src/session/log.ts",
		);
		const source = `
			import { rotateProcessLog, useProcessLogStreams } from ${JSON.stringify(module)};
			import { existsSync, truncateSync, writeSync } from "node:fs";
			const path = ${JSON.stringify(log)};
			useProcessLogStreams([1, 2]);
			const finish = await rotateProcessLog(path, [1, 2]);
			await Promise.all([
				new Promise(done => process.stderr.write("before-err\\n", done)),
				new Promise(done => process.stdout.write("before-out\\n", done)),
			]);
			truncateSync(path, ${limit});
			async function write(fd) {
				for (let i = 0; i < 60; i++) {
					writeSync(fd, fd + "/" + i + "\\n");
					await Bun.sleep(20);
				}
			}
			await Promise.all([write(1), write(2)]);
			if (!existsSync(path + ".1")) process.exit(2);
			process.stderr.write("after-err\\n");
			process.stdout.write("after-out\\n");
			await finish();
		`;
		const child = Bun.spawn([process.execPath, "-e", source], {
			stdout: fd,
			stderr: fd,
		});
		expect(await child.exited).toBe(0);
		const previous = Bun.file(`${log}.1`);
		const head = await previous.slice(0, 32).text();
		const current = await Bun.file(log).text();
		const lines = ((await previous.slice(limit).text()) + current)
			.trim()
			.split("\n");
		for (const stream of ["err", "out"]) {
			expect(head).toContain(`before-${stream}`);
			expect(current).toContain(`after-${stream}`);
		}
		for (const output of [1, 2])
			expect(lines.filter((line) => line.startsWith(`${output}/`))).toEqual(
				Array.from({ length: 60 }, (_, i) => `${output}/${i}`),
			);
	} finally {
		closeSync(fd);
	}
}, 10000);
