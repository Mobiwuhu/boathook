import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { t, withLanguage } from "@boathook/i18n";

test("translation preserves literal braces and parameter whitespace", () => {
	const sort = "  first line\n  second line\n";
	expect(t("release.releaseLicenses.thirdPartyNotices", { sort })).toBe(
		"# Third-party notices\n\n  first line\n  second line\n\n",
	);
	expect(
		withLanguage("zh-CN", () =>
			t("help.workflows.sessionNameFlowRunNameFile", {
				example: "{{key}}",
				FLOW_REPORTER_HELP: "text",
			}),
		),
	).toContain('使用 {"command":"plugin ID COMMAND"}');
});

test("i18n lint rejects literal replies and eager schema translations", async () => {
	const repo = resolve(import.meta.dir, "..");
	const cwd = await mkdtemp(join(tmpdir(), "boathook-i18n-"));
	try {
		for (const root of ["apps", "packages", "scripts", "examples"])
			await mkdir(join(cwd, root));
		for (const file of ["install.sh", "setup.sh", "scripts/install-entry.sh"])
			await Bun.write(join(cwd, file), Bun.file(join(repo, file)));
		await Bun.write(
			join(cwd, "apps/reply.ts"),
			[
				'const bad = { ok: true, data: "Hovered" };',
				'z.string().refine(ok, t("help.artifacts.chooseFullOrSelector"));',
				'z.string().min(1, { error: t("help.artifacts.chooseFullOrSelector") });',
				"// 中文注释可以保留",
				'const reply = { ok: true, data: t("commands.hover.hovered", { target }) };',
				"const raw = { data: value };",
				'z.string().refine(ok, { error: () => t("help.artifacts.chooseFullOrSelector") });',
			].join("\n"),
		);
		const result = Bun.spawnSync(
			[process.execPath, join(repo, "scripts/check-i18n.ts")],
			{ cwd },
		);
		expect(result.exitCode).toBe(1);
		const errors = result.stderr.toString().trim().split("\n");
		expect(errors, errors.join("\n")).toHaveLength(3);
		expect(errors[0]).toMatch(/reply\.ts:1:.*Use an i18n message key/);
		expect(errors[1]).toMatch(
			/reply\.ts:2:.*Translate validation errors lazily/,
		);
		expect(errors[2]).toMatch(
			/reply\.ts:3:.*Translate validation errors lazily/,
		);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
