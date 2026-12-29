// Only run on main pushes. Read GitHub's job metadata, never PR artifacts.
import { appendFile } from "node:fs/promises";
import { $ } from "bun";

type Check = { name: string; conclusion: string };
type Job = Check & {
	run_id: number;
	head_sha: string;
	labels: string[];
	steps: Check[];
};
type Push = {
	repo: string;
	sha: string;
	base: string;
	head: string;
	tree: string;
};
type Lookup = (path: string) => Promise<unknown>;
type Pull = {
	number: number;
	merged_at: string;
	merge_commit_sha: string;
	base: { ref: string };
	head: { sha: string; repo: { full_name: string } };
};
type Run = {
	id: number;
	status: string;
	conclusion: string;
	event: string;
	head_repository: { full_name: string };
	head_sha: string;
	path: string;
	created_at: string;
	updated_at: string;
};

// Reuse requires the real native jobs, independently of the four status gates.
const three = ["lifecycle config", "plugins pages", "input network"];
const platforms = [
	["linux", "ubuntu-24.04", three],
	["linux-arm", "ubuntu-24.04-arm", three],
	["intel", "macos-15-intel", three],
	["apple", "macos-15", ["lifecycle config input", "plugins pages network"]],
] as const;
const ciJobs = [
	...platforms.flatMap(([job, os, shards]) =>
		shards.map((shard) => ({
			name: `${job} (${shard})`,
			os,
			steps: [
				"Install Bun",
				"Install dependencies",
				"Build boathook",
				os.startsWith("macos")
					? "Install Chromium (macOS)"
					: "Install Chromium (Linux)",
				"Set browser executable",
				"Run boathook session smoke tests",
				...(shard.startsWith("plugins ")
					? [
							"Check repository",
							"Run unit and fuzz tests",
							...(job !== "linux-arm"
								? [
										"Prepare FFmpeg build tools",
										"Build and test installed release",
									]
								: []),
							...(job === "linux" ? ["Preview release bump"] : []),
						]
					: []),
				...(shard.startsWith("lifecycle ")
					? ["Run HTTP and WebSocket smoke tests"]
					: []),
			],
		})),
	),
	...["wait", "except-wait"].map((group) => ({
		name: `models (${group})`,
		os: "ubuntu-24.04",
		steps: [
			"Check out TLC sources",
			"Verify and build TLC",
			"Check TLA+ models and expected counterexamples",
		],
	})),
];

export async function evidence(
	push: Push,
	api: Lookup,
	workflow: "ci" | "benchmarks",
) {
	const { repo, sha, base, head, tree } = push;
	const pulls = (await api(`commits/${sha}/pulls`)) as Pull[];
	const pr = pulls.find(
		(p) =>
			p.merged_at &&
			p.merge_commit_sha === sha &&
			p.base.ref === "main" &&
			p.head.sha === head &&
			p.head.repo?.full_name === repo,
	);
	if (!pr) return;
	// Never filter by success: a later cancellation or failure invalidates older results.
	const {
		workflow_runs: [run],
	} = (await api(
		`actions/workflows/${workflow}.yml/runs?event=pull_request&head_sha=${head}&per_page=1`,
	)) as { workflow_runs: Run[] };
	if (
		!run ||
		!Number.isSafeInteger(run.id) ||
		run.event !== "pull_request" ||
		run.path !== `.github/workflows/${workflow}.yml` ||
		run.head_repository?.full_name !== repo ||
		run.head_sha !== head ||
		run.status !== "completed" ||
		run.conclusion !== "success"
	)
		return;
	const merged = Date.parse(pr.merged_at),
		created = Date.parse(run.created_at),
		finished = Date.parse(run.updated_at);
	if (
		!(
			created <= finished &&
			finished <= merged &&
			merged - created <= 24 * 3600_000
		)
	)
		return;
	const { jobs, total_count } = (await api(
		`actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
	)) as { jobs: Job[]; total_count: number };
	if (jobs.length !== total_count) return;
	const expected =
		workflow === "ci"
			? ciJobs
			: [
					{
						name: "benchmarks",
						os: "ubuntu-24.04",
						steps: [
							"Install Bun",
							"Install dependencies",
							"Install browser binaries",
							"Build boathook",
							"Run regression benchmark suite",
							"Run workload benchmark suite",
							"Both benchmarks passed",
						],
					},
				];
	// The REST head_sha identifies the branch. The checkout step name records
	// GitHub's synthetic PR merge ref and SHA for each of the actual jobs.
	const prefix = `Checkout refs/pull/${pr.number}/merge at `;
	let checkout: string | undefined;
	for (const { name, os, steps } of expected) {
		const matches = jobs.filter((j) => j.name === name);
		const job = matches[0];
		if (
			matches.length !== 1 ||
			!job ||
			job.run_id !== run.id ||
			job.head_sha !== head ||
			job.conclusion !== "success" ||
			!job.labels.includes(os)
		)
			return;
		const passed = job.steps
			.filter((s) => s.conclusion === "success")
			.map((s) => s.name);
		const checkouts = passed.filter((s) => s.startsWith("Checkout refs/"));
		const actual =
			checkouts[0]?.startsWith(prefix) && checkouts[0].slice(prefix.length);
		if (
			checkouts.length !== 1 ||
			!actual ||
			!/^[0-9a-f]{40}$/.test(actual) ||
			(checkout && checkout !== actual) ||
			!steps.every((s) => passed.includes(s))
		)
			return;
		checkout = actual;
	}
	if (!checkout) return;
	const commit = (await api(`git/commits/${checkout}`)) as {
		tree: { sha: string };
		parents: { sha: string }[];
	};
	if (
		commit.tree.sha !== tree ||
		commit.parents.length !== 2 ||
		commit.parents[0]?.sha !== base ||
		commit.parents[1]?.sha !== head
	)
		return;
	return run.id;
}

if (import.meta.main) {
	const {
		GITHUB_REPOSITORY: repo,
		GITHUB_SHA: sha,
		BEFORE: base,
		GITHUB_OUTPUT,
		GITHUB_STEP_SUMMARY,
	} = process.env;
	if (!repo || !sha || !base || !GITHUB_OUTPUT || !GITHUB_STEP_SUMMARY)
		throw Error("Missing push metadata");
	const [revision, tree, first, head, extra] = (
		await $`git show -s --format=%H%x20%T%x20%P HEAD`.text()
	)
		.trim()
		.split(" ");
	if (revision !== sha || !tree || first !== base || !head || extra) {
		console.log("Full checks: not a single merge on the previous main tip.");
	} else {
		const push = { repo, sha, head, base, tree };
		const api: Lookup = (path) =>
			$`gh api ${`repos/${repo}/${path}`}`.quiet().json();
		// On changes to validation policy or dependencies, log the decision but
		// always run the full suite on main as well. This includes the rollout PR.
		const unchanged =
			(
				await $`git diff --quiet HEAD^ HEAD -- .github .bun-version bun.lock`.nothrow()
			).exitCode === 0;
		for (const workflow of ["ci", "benchmarks"] as const) {
			const id = await evidence(push, api, workflow).catch((error) => {
				console.warn(`Cannot verify ${workflow}`, error.message);
			});
			const reuse = Boolean(id && unchanged);
			await appendFile(
				GITHUB_OUTPUT,
				`${workflow === "ci" ? "tested" : "benchmarked"}=${reuse}\n`,
			);
			const match = id
				? `[PR run ${id}](https://github.com/${repo}/actions/runs/${id})`
				: "no matching PR evidence";
			const decision = reuse
				? "reused"
				: unchanged
					? "run on main"
					: "run on main (policy or dependencies changed)";
			await appendFile(
				GITHUB_STEP_SUMMARY,
				`- ${workflow} — ${decision} · ${match}\n`,
			);
		}
	}
}
