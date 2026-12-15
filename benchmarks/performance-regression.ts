import {
	assertSuccess,
	createFlowFile,
	fixtureUrl,
	resolveOutputDir,
	withBenchmarkSession,
	writeJsonArtifact,
} from "./lib.ts";

const iterations = Number.parseInt(
	process.env.BOATHOOK_BENCHMARK_ITERATIONS ?? "10",
	10,
);
const outDir = resolveOutputDir("regression");

const registerUrl = fixtureUrl("register.html");
const welcomeUrl = fixtureUrl("welcome.html");
const testPageUrl = fixtureUrl("test-page.html");

const flowFile = createFlowFile(outDir, "warm-flow.json", [
	{ command: "goto", input: { url: registerUrl } },
	{ command: "snapshot" },
	{ command: "text" },
]);

await withBenchmarkSession(welcomeUrl, async ({ run, startupMs }) => {
	const benchmarkRun = await run([
		"--json",
		"benchmark",
		"--iterations",
		String(iterations),
	]);
	assertSuccess(benchmarkRun, "benchmark");

	const benchmark = JSON.parse(benchmarkRun.stdout).data as {
		iterations: number;
		results: Array<{ name: string; p50: number; p95: number; p99: number }>;
		target: string;
	};

	const navigateWarm = await run(["goto", testPageUrl]);
	assertSuccess(navigateWarm, "warm goto");

	const snapshotFirst = await run(["--json", "snapshot"]);
	assertSuccess(snapshotFirst, "first snapshot");

	const snapshotCached = await run(["--json", "snapshot"]);
	assertSuccess(snapshotCached, "cached snapshot");

	const flowRun = await run(["--json", "flow", "run", flowFile]);
	assertSuccess(flowRun, "flow warm path");

	const report = {
		timestamp: new Date().toISOString(),
		iterations,
		coldStartMs: startupMs,
		warmGotoMs: navigateWarm.durationMs,
		snapshotMs: {
			first: snapshotFirst.durationMs,
			cached: snapshotCached.durationMs,
		},
		flowMs: flowRun.durationMs,
		benchmark,
	};

	const outPath = writeJsonArtifact(
		outDir,
		"performance-regression.json",
		report,
	);
	process.stdout.write(`${JSON.stringify({ outPath, ...report }, null, 2)}\n`);
});
