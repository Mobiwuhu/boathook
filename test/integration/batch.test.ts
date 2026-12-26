import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { readBuiltinCliInput } from "@boathook/core/client";
import { parseBatchLine } from "../../apps/cli/src/cli/batch.ts";
import { commandCall } from "../../apps/cli/src/cli/operands.ts";
import {
	parseConfigJson,
	resolveConfig,
} from "../../packages/core/src/config/session.ts";
import { generateToken } from "../../packages/core/src/ipc/auth.ts";
import {
	prepareSessionDirectories,
	sessionPaths,
} from "../../packages/core/src/session/paths.ts";
import { writeRecord } from "../../packages/core/src/session/store.ts";
import { socketTestDirectory } from "../support/socket-command.ts";

function batch(directory: string, input: string, options: string[] = []) {
	const child = Bun.spawn(
		[
			process.execPath,
			"apps/cli/src/boathook.ts",
			"--json",
			"--session",
			"qa",
			...options,
			"batch",
		],
		{
			env: { ...process.env, HOME: directory, BOATHOOK_STATE_DIR: directory },
			stdin: Buffer.from(input),
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5000,
		},
	);
	return Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]).then(([code, stdout, stderr]) => {
		expect(stderr).toBe("");
		return {
			code,
			rows: stdout
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line)),
		};
	});
}

test("batch sends one named request per line with fresh language, stops at the first failure and never replays", async () => {
	const directory = socketTestDirectory();
	const previous = process.env.BOATHOOK_STATE_DIR;
	process.env.BOATHOOK_STATE_DIR = directory;
	try {
		const paths = sessionPaths("qa");
		prepareSessionDirectories(paths);
		await writeRecord(paths.sessionPath, {
			name: "qa",
			config: await resolveConfig(parseConfigJson("{}")),
		});
		generateToken(paths.tokenPath);
		const calls: unknown[] = [];
		const server = Bun.listen({
			unix: paths.socketPath,
			socket: {
				async data(socket, chunk) {
					const request = JSON.parse(chunk.toString());
					calls.push(request);
					await Bun.write(
						join(directory, "config.json"),
						JSON.stringify({ language: "zh-CN" }),
					);
					const response =
						calls.length === 1
							? { ok: true, format: "json", data: { ref: "@e1" } }
							: {
									ok: false,
									code: "COMMAND_OUTCOME_UNKNOWN",
									error: "lost",
									exitCode: 3,
								};
					socket.end(`${JSON.stringify(response)}\n`);
				},
			},
		});
		try {
			const result = await batch(
				directory,
				'["--tab","editor","snapshot","-i"]\r\n["--timeout","250","eval","42"]\n["click","#save"]\n',
				["--timeout", "900"],
			);
			expect(calls).toHaveLength(2);
			expect(calls[0]).toMatchObject({
				language: "en",
				command: "snapshot",
				tab: "editor",
				timeout: 900,
				input: { interactive: true },
				json: true,
			});
			expect(calls[1]).toMatchObject({
				language: "zh-CN",
				command: "eval",
				timeout: 250,
				input: { expression: ["42"] },
				json: true,
			});
			expect(calls[1]).not.toHaveProperty("tab");
			expect(result).toEqual({
				code: 3,
				rows: [
					{
						command: "snapshot",
						session: "qa",
						ok: true,
						data: { ref: "@e1" },
					},
					{
						command: "eval",
						session: "qa",
						ok: false,
						error: { code: "COMMAND_OUTCOME_UNKNOWN", message: "lost" },
					},
				],
			});
		} finally {
			server.stop(true);
		}
	} finally {
		if (previous === undefined) delete process.env.BOATHOOK_STATE_DIR;
		else process.env.BOATHOOK_STATE_DIR = previous;
		await rm(directory, { recursive: true, force: true });
	}
});

test("only browser and plugin calls can use a batch row", () => {
	const target = { session: "qa", json: true };
	for (const line of [
		"",
		"[]",
		"[null]",
		"{",
		'["--boathook-daemon"]',
		'["session","stop","qa"]',
		'["batch"]',
		'["--session","qa","snapshot"]',
		'["--draft","a","title"]',
		'["--no-json","title"]',
		'["--json=true","title"]',
		'["plugin","install","foo"]',
		'["snapshot","-h"]',
		'["--llms-full"]',
	])
		expect(() => parseBatchLine(Buffer.from(line), target), line).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENTS" }),
		);
	expect(() =>
		parseBatchLine(Buffer.from([91, 34, 255, 34, 93]), target),
	).toThrow();
	const { parsed, operands } = parseBatchLine(
		Buffer.from(
			'["--tab=t","run-code","return 1","--","--session","other","-h"]',
		),
		target,
	);
	expect(parsed).toMatchObject({ session: "qa", tab: "t", json: true });
	expect(operands).toEqual(["return 1", "--", "--session", "other", "-h"]);
});

test("batch reserves stdin only when the named input would read from it", async () => {
	for (const args of [
		["eval", "--stdin"],
		["run-code", "return input", "--input=-"],
	])
		await expect(
			readBuiltinCliInput(commandCall(args), undefined),
		).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
	for (const args of [
		["eval", "--stdin=false", "42"],
		["run-code", "return input", "--input-json", "42"],
	])
		await readBuiltinCliInput(commandCall(args), undefined);
});

test("a malformed first line stops before the queued browser action", async () => {
	const directory = socketTestDirectory();
	try {
		const result = await batch(directory, '[null]\n["click","#save"]\n');
		expect(result.code).toBe(2);
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]).toMatchObject({
			ok: false,
			command: "batch",
			session: "qa",
			error: { code: "INVALID_ARGUMENTS" },
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
