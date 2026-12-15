import { join } from "node:path";
import {
	assertSuccess,
	createFlowFile,
	fixtureUrl,
	resolveOutputDir,
	withBenchmarkSession,
	writeJsonArtifact,
} from "./lib.ts";

const outDir = resolveOutputDir("workloads");
const screenshotDir = join(outDir, "screenshots");
const traceDir = join(outDir, "traces");

const workloads = [
	{
		name: "warm-inspection",
		steps: [
			{ command: "goto", input: { url: fixtureUrl("welcome.html") } },
			{ command: "snapshot" },
			{ command: "text" },
			{
				command: "screenshot take",
				input: { out: join(screenshotDir, "warm-inspection.png") },
			},
		],
	},
	{
		name: "artifact-capture",
		steps: [
			{ command: "goto", input: { url: fixtureUrl("register.html") } },
			{ command: "trace start", input: { snapshots: true, screenshots: true } },
			{ command: "snapshot", json: true },
			{
				command: "screenshot take",
				input: { out: join(screenshotDir, "artifact-capture.png") },
			},
			{
				command: "trace stop",
				input: { out: join(traceDir, "artifact-capture.zip") },
			},
		],
	},
	{
		name: "error-review",
		steps: [
			{
				command: "goto",
				input: { url: fixtureUrl("settings-with-error.html") },
			},
			{ command: "text" },
			{ command: "snapshot" },
			{
				command: "screenshot take",
				input: { out: join(screenshotDir, "error-review.png") },
			},
		],
	},
];

const results: Array<{
	name: string;
	durationMs: number;
	exitCode: number;
	stderr: string;
}> = [];

await withBenchmarkSession(fixtureUrl("welcome.html"), async ({ run }) => {
	for (const workload of workloads) {
		const flowFile = createFlowFile(
			outDir,
			`${workload.name}.json`,
			workload.steps,
		);
		const result = await run(["--json", "flow", "run", flowFile]);
		assertSuccess(result, workload.name);
		results.push({
			name: workload.name,
			durationMs: result.durationMs,
			exitCode: result.exitCode,
			stderr: result.stderr,
		});
	}

	const report = {
		timestamp: new Date().toISOString(),
		workloads: results,
	};
	const outPath = writeJsonArtifact(outDir, "workloads.json", report);
	process.stdout.write(`${JSON.stringify({ outPath, ...report }, null, 2)}\n`);
});
