import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("plans the highest bump from unpublished commits", async () => {
	const repo = mkdtempSync(join(tmpdir(), "boathook-release-plan-"));
	const output = join(repo, "outputs");
	const script = join(import.meta.dir, "../scripts/plan-release.ts");
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd: repo });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	};
	const commit = (message: string) =>
		git("commit", "--allow-empty", "-m", message);
	async function expectBump(tag: string, type = "", args: string[] = []) {
		await Bun.write(output, "");
		const result = Bun.spawnSync([process.execPath, script, ...args], {
			cwd: repo,
			env: { ...process.env, GITHUB_OUTPUT: output },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		expect(await Bun.file(output).text()).toBe(
			`base_version=${tag}\nrelease_type=${type}\nrelease_enabled=${Boolean(type)}\n`,
		);
	}

	try {
		git("init", "--initial-branch=main");
		git("config", "user.name", "Release Test");
		git("config", "user.email", "release-test@example.com");
		git("config", "core.hooksPath", join(repo, "hooks"));
		git("config", "commit.gpgsign", "false");
		commit("feat!: originally shipped");
		git("tag", "v0.1.3");
		commit("chore: update CI metadata");
		await expectBump("0.1.3");

		git("switch", "--detach");
		commit("chore: release v0.1.4");
		git("tag", "v0.1.4");
		git("switch", "main");
		commit("test: exercise release checks");
		await expectBump("0.1.4");
		await expectBump("0.1.4", "", ["auto", "v0.1.3", "main"]);
		await expectBump("0.1.4", "major", ["major"]);
		commit("fix(timeout): bound the wait");
		await expectBump("0.1.4", "patch");
		commit("feat(canvas): add a shortcut");
		commit("fix(canvas): handle a missing target");
		await expectBump("0.1.4", "minor");
		commit("chore(api)!: remove an option");
		await expectBump("0.1.4", "major");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
