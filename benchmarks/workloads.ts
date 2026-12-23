import { join } from "node:path";
import {
	fixtureUrl,
	measureCommands,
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
		commands: [
			["goto", fixtureUrl("welcome.html")],
			["snapshot"],
			["text"],
			[
				"screenshot",
				"take",
				"--out",
				join(screenshotDir, "warm-inspection.png"),
			],
		],
	},
	{
		name: "artifact-capture",
		commands: [
			["goto", fixtureUrl("register.html")],
			["trace", "start", "--snapshots", "--screenshots"],
			["snapshot"],
			[
				"screenshot",
				"take",
				"--out",
				join(screenshotDir, "artifact-capture.png"),
			],
			["trace", "stop", "--out", join(traceDir, "artifact-capture.zip")],
		],
	},
	{
		name: "error-review",
		commands: [
			["goto", fixtureUrl("settings-with-error.html")],
			["text"],
			["snapshot"],
			["screenshot", "take", "--out", join(screenshotDir, "error-review.png")],
		],
	},
];
await withBenchmarkSession(fixtureUrl("welcome.html"), async ({ run }) => {
	const results = [];
	for (const { name, commands } of workloads)
		results.push({ name, ...(await measureCommands(run, commands)) });
	const report = {
		timestamp: new Date().toISOString(),
		workloads: results,
	};
	const outPath = writeJsonArtifact(outDir, "workloads.json", report);
	process.stdout.write(`${JSON.stringify({ outPath, ...report }, null, 2)}\n`);
});
