import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t } from "@boathook/i18n";
import type { BrowserContext, Page } from "playwright";
import { z } from "zod";
import { driverOptions } from "../browser/driver.ts";
import { clearRefs, createRefState, withRefState } from "../browser/refs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { handleSnapshot } from "./snapshot.ts";

export type BenchmarkDeps = {
	context: BrowserContext;
	scratchPage?: Page;
};

const TEST_PAGE = /* i18n-technical: Machine-readable syntax or value */ `data:text/html,<html><body>
<h1>Benchmark</h1>
<form>
<input type="text" name="query" placeholder="Search...">
<button type="button">Submit</button>
<a href="#">Link</a>
</form>
</body></html>`;

export const benchmarkOptions = z.object({
	iterations: z
		.string()
		.regex(/^[0-9]+$/, {
			error: () => t("commands.benchmark.expectedPositiveDecimalInteger"),
		})
		.transform(Number)
		.pipe(z.number().int().positive())
		.optional(),
});

export function computePercentiles(sorted: number[]): {
	p50: number;
	p95: number;
	p99: number;
} {
	const len = sorted.length;
	const last = sorted.at(-1) ?? 0;
	return {
		p50: sorted[Math.floor(len * 0.5)] ?? last,
		p95: sorted[Math.floor(len * 0.95)] ?? last,
		p99: sorted[Math.floor(len * 0.99)] ?? last,
	};
}

export function formatBenchmarkResults(
	results: { name: string; p50: number; p95: number; p99: number }[],
	iterations: number,
): string {
	const lines = [
		t("commands.benchmark.benchmarkIterationsEach", { iterations }),
		"",
	];

	const rows = results.map((r) => ({
		...r,
		name: r.name === "goto" ? t("commands.benchmark.gotoLocal") : r.name,
	}));
	const maxName = Math.max(...rows.map((r) => r.name.length), 0);

	for (const r of rows) {
		const pad = r.name.padEnd(maxName);
		lines.push(
			`  ${pad}  p50: ${String(r.p50).padStart(4)}ms   p95: ${String(r.p95).padStart(4)}ms   p99: ${String(r.p99).padStart(4)}ms`,
		);
	}

	lines.push("");
	lines.push(t("commands.benchmark.targetP95MsNonScreenshotCommands"));

	return lines.join("\n");
}

async function measureOp(
	fn: () => Promise<void>,
	iterations: number,
): Promise<number[]> {
	const durations: number[] = [];
	for (let i = 0; i < iterations; i++) {
		const start = performance.now();
		await fn();
		durations.push(Math.round(performance.now() - start));
	}
	return durations.sort((a, b) => a - b);
}

// Run the same projection, field reads and JSON rendering as a normal snapshot.
// The scratch page must never publish references into the selected tab.
async function measureSnapshots(page: Page, iterations: number) {
	const refs = createRefState();
	try {
		return await withRefState(
			refs,
			() =>
				measureOp(async () => {
					const result = await handleSnapshot(page, { json: true });
					if (!result.ok) throw new Error(result.error);
				}, iterations),
			driverOptions().signal,
		);
	} finally {
		clearRefs(refs);
	}
}

export async function handleBenchmark(
	deps: BenchmarkDeps,
	{ iterations = 10, json }: { iterations?: number; json?: boolean } = {},
): Promise<Response> {
	let directory: string | undefined;
	let openedPage: Page | undefined;
	let result: Response;
	try {
		directory = await mkdtemp(join(tmpdir(), "boathook-benchmark-"));
		const screenshotPath = join(directory, "capture.png");
		// Keep benchmark navigation out of the selected tab's history.
		const page = deps.scratchPage ?? (await deps.context.newPage());
		openedPage = page;
		// Navigate to test page
		await page.goto(TEST_PAGE, driverOptions());

		const results: { name: string; p50: number; p95: number; p99: number }[] =
			[];

		// goto (local)
		const gotoLocal = await measureOp(
			() => page.goto(TEST_PAGE, driverOptions()).then(() => {}),
			iterations,
		);
		results.push({
			name: "goto",
			...computePercentiles(gotoLocal),
		});

		const snapshotDurations = await measureSnapshots(page, iterations);
		results.push({
			name: "snapshot",
			...computePercentiles(snapshotDurations),
		});

		// screenshot
		const screenshotDurations = await measureOp(
			() =>
				page
					.screenshot({ path: screenshotPath, ...driverOptions() })
					.then(() => {}),
			iterations,
		);
		results.push({
			name: "screenshot",
			...computePercentiles(screenshotDurations),
		});

		// click — use a button on the test page
		const clickDurations = await measureOp(async () => {
			await page.locator("button").click(driverOptions());
		}, iterations);
		results.push({ name: "click", ...computePercentiles(clickDurations) });

		// fill — use an input on the test page
		const fillDurations = await measureOp(async () => {
			await page.locator("input[name=query]").fill("test", driverOptions());
		}, iterations);
		results.push({ name: "fill", ...computePercentiles(fillDurations) });

		result = json
			? jsonResponse(
					{
						iterations,
						results,
						target: {
							metric: "p95",
							operator: "<",
							thresholdMs: 200,
							exclude: ["screenshot"],
						},
					},
					2,
				)
			: { ok: true, data: formatBenchmarkResults(results, iterations) };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		result = {
			ok: false,
			error: t("commands.benchmark.benchmarkFailed", { message }),
		};
	}
	const cleanup = await Promise.allSettled([
		deps.scratchPage
			? openedPage?.goto(
					/* i18n-technical: Machine-readable syntax or value */ "about:blank",
				)
			: openedPage?.close(),
		directory && rm(directory, { recursive: true, force: true }),
	]);
	const failures = cleanup.flatMap((step) =>
		step.status === "rejected" ? [String(step.reason)] : [],
	);
	if (!failures.length) return result;
	return {
		ok: false,
		error: [
			result.ok ? undefined : result.error,
			t("commands.benchmark.benchmarkCleanupFailed", {
				failures: failures.join("; "),
			}),
		]
			.filter(Boolean)
			.join("\n"),
	};
}
