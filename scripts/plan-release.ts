import { appendFile } from "node:fs/promises";
import { t } from "@boathook/i18n";
import conventionalCommits from "conventional-changelog-conventionalcommits";
import { CommitParser } from "conventional-commits-parser";
import { releaseVersion } from "../apps/cli/src/cli/release.ts";

type ReleaseBump = { type: "patch" | "minor" | "major"; reason: string };
const parser = new CommitParser((await conventionalCommits()).parser);

function git(...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args]);
	if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim());
	return result.stdout.toString().trimEnd();
}

function isAncestor(commit: string, descendant: string): boolean {
	const result = Bun.spawnSync([
		"git",
		"merge-base",
		"--is-ancestor",
		commit,
		descendant,
	]);
	if (result.exitCode === 0) return true;
	if (result.exitCode === 1) return false;
	throw new Error(result.stderr.toString().trim());
}

function latestReleaseTag(): string | undefined {
	return git(
		"tag",
		"--list",
		"v[0-9]*",
		/* i18n-technical: Machine-readable syntax or value */ "--sort=-version:refname",
	)
		.split("\n")
		.find((tag) => releaseVersion.test(tag.slice(1)));
}

function automaticBump(
	source: string,
	main: string,
	tag?: string,
): ReleaseBump | undefined {
	const refs = source === main ? [source] : [main, source];
	if (tag) {
		const tagged = git("rev-parse", `refs/tags/${tag}^{commit}`);
		if (source === main && isAncestor(source, tagged)) return;
		// Automatic release tags wrap the tested main commit in a version-only commit.
		const subject = git("show", "-s", "--format=%s", tagged);
		const base =
			subject === `chore: release ${tag}`
				? git("rev-parse", `${tagged}^`)
				: tagged;
		if (!isAncestor(base, main)) {
			throw new Error(
				t("release.planRelease.doesNotCoverAnAncestor", { tag, main }),
			);
		}
		refs.push(`^${base}`);
	}

	let bump: ReleaseBump | undefined;
	for (const message of git("log", "-z", "--format=%B", ...refs).split("\0")) {
		if (!message.trim()) continue;
		const { type, notes } = parser.parse(message);
		const reason = message.split("\n", 1)[0] ?? "";
		if (notes.length) return { type: "major", reason };
		if (type === "feat") bump = { type: "minor", reason };
		if (type === "fix" && !bump) bump = { type: "patch", reason };
	}
	return bump;
}

const [requested = "auto", ref = "HEAD", mainRef = ref, ...extra] =
	process.argv.slice(2);
if (
	extra.length ||
	!["auto", "initial", "patch", "minor", "major"].includes(requested)
) {
	throw new Error(t("release.planRelease.usageBunScriptsPlanReleaseTs"));
}
function resolveRef(ref: string): string {
	return git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
}

const source = resolveRef(ref);
const tag = latestReleaseTag();
const bump =
	requested === "auto"
		? automaticBump(source, resolveRef(mainRef), tag)
		: undefined;
const type = requested === "auto" ? bump?.type : requested;
const base = tag ?? t("release.planRelease.startOfHistory");
const decision = type
	? `Release ${type}`
	: t("release.planRelease.skipRelease");
console.log(
	t("release.planRelease.since", {
		decision,
		source,
		base,
		suffix: bump ? ` (${bump.reason})` : "",
	}),
);
if (process.env.GITHUB_OUTPUT) {
	await appendFile(
		process.env.GITHUB_OUTPUT,
		`base_version=${tag?.slice(1) ?? ""}\nrelease_type=${type ?? ""}\nrelease_enabled=${Boolean(type)}\n`,
	);
}
