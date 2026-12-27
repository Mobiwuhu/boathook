import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSettings } from "./support/records.ts";

const action = await Bun.file(".github/actions/boathook/action.yml").text();

describe("boathook GitHub Action", () => {
	test("builds the boathook checkout", () => {
		expect(action).toContain("using: composite");
		expect(action).toContain("bun install --frozen-lockfile");
		expect(action).toContain("bun run build");
		expect(action).toContain("dist/boathook");
	});

	test("opens and cleans up an isolated session", () => {
		expect(action).toContain("BOATHOOK_STATE_DIR=$(mktemp -d)");
		expect(action).toContain("session start qa --config -");
		expect(action).toContain("scripts/github-action.ts");
		expect(action).toContain("session stop qa");
	});

	test("passes arguments literally and localizes invalid JSON and argument types", async () => {
		const state = await mkdtemp(join(tmpdir(), "boathook-action-"));
		const run = (args: string) =>
			Bun.spawnSync(
				[process.execPath, "scripts/github-action.ts", "/bin/echo"],
				{
					env: {
						...process.env,
						BOATHOOK_STATE_DIR: state,
						BOATHOOK_QA_ARGS: args,
					},
				},
			);
		try {
			const valid = run('["eval","a && b"]');
			expect(valid.exitCode).toBe(0);
			expect(valid.stdout.toString().trim()).toBe("--session qa eval a && b");
			const malformed = run("[");
			expect(malformed.exitCode).toBe(1);
			expect(malformed.stderr.toString()).toContain(
				"non-empty JSON array of strings",
			);
			setSettings(state, { language: "zh-CN" });
			for (const input of ["[]", "[1]"]) {
				const invalid = run(input);
				expect(invalid.exitCode).toBe(1);
				expect(invalid.stderr.toString()).toContain("非空的 JSON 字符串数组");
			}
		} finally {
			await rm(state, { recursive: true, force: true });
		}
	});
});
