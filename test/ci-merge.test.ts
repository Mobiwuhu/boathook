import { expect, test } from "bun:test";
import { evidence } from "../.github/scripts/verify-merge.ts";
import { suites } from "../scripts/smoke/suites.ts";

const push = {
	repo: "owner/tool",
	sha: "1".repeat(40),
	base: "2".repeat(40),
	head: "3".repeat(40),
	tree: "4".repeat(40),
};
const checkout = "5".repeat(40);
type Step = {
	run?: string;
	name: string;
	if?: string;
	uses?: string;
	with?: { ref?: string };
};
type Job = {
	steps: Step[];
	"runs-on": string;
	strategy: {
		matrix: {
			suites?: string[];
			group?: string[];
			include: { os: string; job: string }[];
		};
	};
	needs: string[];
};
async function load(file: string) {
	const filePath = new URL(`../.github/workflows/${file}.yml`, import.meta.url);
	const workflow = Bun.YAML.parse(await Bun.file(filePath).text()) as {
		jobs: Record<string, Job>;
	};
	return workflow.jobs;
}
const ci = await load("ci");
const benchmarks = await load("benchmarks");
const platforms = ci.test.strategy.matrix.include;
function expand(jobs: Record<string, Job>, id: string) {
	const job = jobs[id];
	const matrix = job.strategy?.matrix;
	return (matrix?.suites ?? matrix?.group ?? [""]).map((shard) => ({
		os: job["runs-on"],
		id,
		shard,
		steps: job.steps,
	}));
}
function fixture(workflow: "ci" | "benchmarks" = "ci") {
	const pr = {
		number: 42,
		merged_at: "2026-01-02T10:00:00Z",
		merge_commit_sha: push.sha,
		base: { ref: "main" },
		head: { sha: push.head, repo: { full_name: push.repo } },
	};
	const run = {
		id: 10,
		event: "pull_request",
		path: `.github/workflows/${workflow}.yml`,
		head_repository: { full_name: push.repo },
		head_sha: push.head,
		status: "completed",
		conclusion: "success",
		created_at: "2026-01-02T09:00:00Z",
		updated_at: "2026-01-02T09:59:00Z",
	};
	const commit = {
		tree: { sha: push.tree },
		parents: [{ sha: push.base }, { sha: push.head }],
	};
	const instances =
		workflow === "ci"
			? [...platforms.map((p) => p.job), "models"].flatMap((id) =>
					expand(ci, id),
				)
			: expand(benchmarks, "benchmarks");
	const jobs = instances.map(({ os, id, shard, steps }) => ({
		name: shard ? `${id} (${shard})` : id,
		labels: [os],
		head_sha: push.head,
		run_id: run.id,
		conclusion: "success",
		steps: steps.map((step) => {
			const condition = step.if ?? "";
			const prefix = condition.match(
				/startsWith\(matrix.suites, '([^']+)'\)/,
			)?.[1];
			const skip =
				(prefix && !shard.startsWith(prefix)) ||
				(condition.includes("github.job == 'linux'") && id !== "linux") ||
				(condition.includes("github.job != 'linux-arm'") &&
					id === "linux-arm") ||
				(condition.includes("runner.os") &&
					!condition.includes(os.startsWith("macos") ? "macOS" : "Linux"));
			return {
				name: step.name
					.replace(/\$\{\{ github\.ref \}\}/, "refs/pull/42/merge")
					.replace(/\$\{\{ github\.sha \}\}/, checkout),
				conclusion: skip ? "skipped" : "success",
			};
		}),
	}));
	const listing = { jobs, total_count: jobs.length };
	const paths: Record<string, unknown> = {
		[`commits/${push.sha}/pulls`]: [pr],
		[`actions/workflows/${workflow}.yml/runs?event=pull_request&head_sha=${push.head}&per_page=1`]:
			{ workflow_runs: [run] },
		"actions/runs/10/jobs?filter=latest&per_page=100": listing,
		[`git/commits/${checkout}`]: commit,
	};
	const check = () =>
		evidence(
			push,
			async (path) => {
				if (!(path in paths)) throw Error(path);
				return paths[path];
			},
			workflow,
		);
	const job = jobs[0];
	const first = job?.steps[0];
	if (!job || !first) throw Error("missing matrix or checkout");
	return { check, pr, run, listing, job, first, commit };
}

test("each protected platform covers every smoke suite exactly once", () => {
	expect(platforms).toHaveLength(4);
	expect(ci.test.needs).toContain("models");
	for (const { job, os } of platforms) {
		expect(ci.test.needs).toContain(job);
		expect(ci[job]["runs-on"]).toBe(os);
		const selected = expand(ci, job).flatMap(({ shard }) => shard.split(" "));
		expect(selected.sort()).toEqual([...suites].sort());
	}
});

test("macOS isolates timing-sensitive suites and keeps every failure", () => {
	for (const { id, os, shard, steps } of platforms.flatMap(({ job }) =>
		expand(ci, job),
	)) {
		const step = steps.find(
			(s) => s.name === "Run boathook session smoke tests",
		);
		if (!step?.run) throw Error("missing smoke step");
		// Trace the workflow's Bun invocations without launching browsers in this test.
		const script = `
		bun() {
			printf '%s\\n' "$*"
			[[ "$*" != "run test:integration $FAIL" ]]
		}
		${step.run}`;
		const serial = [
			"intel:lifecycle config",
			"intel:input network",
			"apple:lifecycle config input",
		].includes(`${id}:${shard}`);
		const names = serial ? shard.split(" ") : [shard];
		for (const fail of ["", ...names]) {
			const result = Bun.spawnSync(["bash", "-e", "-c", script], {
				env: {
					...process.env,
					GITHUB_JOB: id,
					RUNNER_OS: os.startsWith("macos") ? "macOS" : "Linux",
					SUITES: shard,
					FAIL: fail,
				},
			});
			expect(result.stdout.toString().trim().split("\n")).toEqual(
				names.map((name) => `run test:integration ${name}`),
			);
			expect(result.exitCode).toBe(fail ? 1 : 0);
		}
	}
});

test("a protected status requires every shard, including both Linux model checks", () => {
	const gate = ci.test.steps[0];
	if (!gate?.run) throw Error("missing platform gate");
	for (const { job } of platforms) {
		for (const result of ["success", "skipped", "cancelled", "failure", ""]) {
			for (const models of ["success", "skipped", "cancelled", "failure", ""]) {
				const { exitCode } = Bun.spawnSync(["bash", "-e", "-c", gate.run], {
					env: {
						...process.env,
						RESULT: result,
						MODELS: models,
						PLATFORM: job,
					},
				});
				expect(exitCode === 0).toBe(
					result === "success" && (job !== "linux" || models === "success"),
				);
			}
		}
	}
});

test("only a matching PR checkout with all four real platform workflows can be reused", async () => {
	const { check, listing } = fixture();
	expect(listing.jobs).toHaveLength(13);
	expect(await check()).toBe(10);
	for (const { steps } of listing.jobs) {
		for (const step of steps) {
			if (step.conclusion !== "success") continue;
			step.conclusion = "skipped";
			expect(await check(), step.name).toBeUndefined();
			step.conclusion = "success";
		}
	}
	for (const job of [
		ci.models,
		...platforms.map((p) => ci[p.job]),
		benchmarks.benchmarks,
	]) {
		expect(job.steps[0]?.uses).toStartWith("actions/checkout@");
		expect(job.steps[0]?.with?.ref).toBeUndefined();
	}
});

test("a passing benchmark job alone cannot hide skipped or failed suites", async () => {
	const { check, job } = fixture("benchmarks");
	expect(await check()).toBe(10);
	for (const step of job.steps.filter(
		(s) => s.name.includes("suite") || s.name === "Both benchmarks passed",
	)) {
		step.conclusion = "skipped";
		expect(await check()).toBeUndefined();
		step.conclusion = "success";
	}
});

const mismatches: Record<string, (data: ReturnType<typeof fixture>) => void> = {
	"wrong merge": ({ pr }) => {
		pr.merge_commit_sha = push.head;
	},
	fork: ({ pr }) => {
		pr.head.repo.full_name = "fork/tool";
	},
	"wrong branch": ({ pr }) => {
		pr.base.ref = "other";
	},
	"wrong workflow": ({ run }) => {
		run.path = ".github/workflows/other.yml";
	},
	"wrong repository": ({ run }) => {
		run.head_repository.full_name = "fork/tool";
	},
	"stale run": ({ run }) => {
		run.created_at = "2026-01-01T09:59:59Z";
	},
	"finished after merge": ({ run }) => {
		run.updated_at = "2026-01-02T10:01:00Z";
	},
	"latest failed": ({ run }) => {
		run.conclusion = "failure";
	},
	"new attempt": ({ run }) => {
		run.status = "in_progress";
	},
	"missing job": ({ listing }) => {
		listing.jobs.pop();
		listing.total_count--;
	},
	"partial response": ({ listing }) => {
		listing.total_count++;
	},
	"duplicate job": ({ job, listing }) => {
		listing.jobs.push(job);
		listing.total_count++;
	},
	"cancelled job": ({ job }) => {
		job.conclusion = "cancelled";
	},
	"wrong runner": ({ job }) => {
		job.labels = [];
	},
	"other PR": ({ first }) => {
		first.name = first.name.replace("/42/", "/43/");
	},
	"mixed merge refs": ({ first }) => {
		first.name = first.name.replace(checkout, push.head);
	},
	"different tree": ({ commit }) => {
		commit.tree.sha = push.base;
	},
	"swapped parents": ({ commit }) => {
		commit.parents.reverse();
	},
	squash: ({ commit }) => {
		commit.parents.pop();
	},
};
for (const [reason, change] of Object.entries(mismatches)) {
	test(`rerun full checks on main for ${reason}`, async () => {
		const data = fixture();
		change(data);
		expect(await data.check()).toBeUndefined();
	});
}
