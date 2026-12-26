import assert from "node:assert/strict";
import {
	assertSuccess,
	fixtureUrl,
	measureCommands,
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

await withBenchmarkSession(welcomeUrl, async ({ run, startupMs }) => {
	const benchmarkRun = await run([
		"--json",
		"benchmark",
		"--iterations",
		String(iterations),
	]);
	assertSuccess(benchmarkRun, "benchmark");

	const benchmark = JSON.parse(benchmarkRun.stdout).data;
	assert.equal(benchmark.iterations, iterations);
	assert.deepEqual(benchmark.target, {
		metric: "p95",
		operator: "<",
		thresholdMs: 200,
		exclude: ["screenshot"],
	});

	const navigateWarm = await run(["goto", testPageUrl]);
	assertSuccess(navigateWarm, "warm goto");

	const snapshotFirst = await run(["--json", "snapshot"]);
	assertSuccess(snapshotFirst, "first snapshot");

	const snapshotCached = await run(["--json", "snapshot"]);
	assertSuccess(snapshotCached, "cached snapshot");

	const commands = [["goto", registerUrl], ["snapshot"], ["text"]];
	const inspection = await measureCommands(run, commands);
	const batch = await run(
		["--json", "batch"],
		commands.map((args) => JSON.stringify(args)).join("\n"),
	);
	assertSuccess(batch, "batch inspection");
	const receipts = batch.stdout
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(
		receipts.map((r) => [r.command, r.ok]),
		commands.map(([command]) => [command, true]),
	);
	assert.equal(receipts[0].data.url, registerUrl);
	assert.equal(receipts[1].data.title, "Register");
	assert.match(receipts[2].data.text, /Submit/);

	const report = {
		timestamp: new Date().toISOString(),
		iterations,
		coldStartMs: startupMs,
		warmGotoMs: navigateWarm.durationMs,
		snapshotMs: {
			first: snapshotFirst.durationMs,
			cached: snapshotCached.durationMs,
		},
		inspection,
		batchInspectionMs: batch.durationMs,
		benchmark,
	};

	const outPath = writeJsonArtifact(
		outDir,
		"performance-regression.json",
		report,
	);
	process.stdout.write(`${JSON.stringify({ outPath, ...report }, null, 2)}\n`);
});
