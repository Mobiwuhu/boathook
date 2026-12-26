import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { withLanguage } from "@boathook/i18n";
import {
	createRefState,
	withRefState,
} from "../../packages/core/src/browser/refs.ts";
import {
	type BenchmarkDeps,
	computePercentiles,
	formatBenchmarkResults,
	handleBenchmark,
} from "../../packages/core/src/commands/benchmark.ts";
import { diagnosticsCommands } from "../../packages/core/src/commands/definitions/diagnostics.ts";
import { prepareCli } from "../support/commands.ts";
import { assignRefs } from "../support/refs.ts";

describe("benchmark arguments", () => {
	const prepare = (...args: string[]) =>
		prepareCli(diagnosticsCommands.benchmark, "benchmark", args);
	test("accepts the omitted option and a positive integer", () => {
		expect(prepare().ok).toBe(true);
		expect(prepare("--iterations", "20").ok).toBe(true);
	});
	test.each([
		"0",
		"-1",
		"2.5",
		"2junk",
		"9e2",
		"9007199254740992",
	])("rejects an invalid iteration count %s", (count) => {
		expect(prepare("--iterations", count)).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
	});
});

describe("computePercentiles", () => {
	test("computes p50, p95, p99 from sorted array", () => {
		// 100 values: 1, 2, ..., 100
		const values = Array.from({ length: 100 }, (_, i) => i + 1);
		const result = computePercentiles(values);

		expect(result.p50).toBe(51);
		expect(result.p95).toBe(96);
		expect(result.p99).toBe(100);
	});

	test("handles single value", () => {
		const result = computePercentiles([42]);
		expect(result.p50).toBe(42);
		expect(result.p95).toBe(42);
		expect(result.p99).toBe(42);
	});

	test("handles two values", () => {
		const result = computePercentiles([10, 20]);
		expect(result.p50).toBe(20);
		expect(result.p95).toBe(20);
		expect(result.p99).toBe(20);
	});
});

describe("formatBenchmarkResults", () => {
	test("formats results with aligned columns", () => {
		const results = [
			{ name: "goto", p50: 12, p95: 18, p99: 22 },
			{ name: "snapshot", p50: 8, p95: 14, p99: 19 },
		];

		const output = formatBenchmarkResults(results, 10);
		expect(output).toContain("Benchmark (10 iterations each)");
		expect(output).toContain("goto (local)");
		expect(output).toContain("snapshot");
		expect(output).toContain("Target: p95 < 200ms");
		expect(output).toContain("p50:");
		expect(output).toContain("p95:");
		expect(output).toContain("p99:");
		const chinese = withLanguage("zh-CN", () =>
			formatBenchmarkResults(results, 10),
		);
		expect(chinese).toContain("goto（本地）");
		expect(chinese).toContain("目标：p95 < 200ms");
		expect(results[0]?.name).toBe("goto");
	});
});

describe("handleBenchmark", () => {
	function mockTempPage() {
		const details = mock(async () => ({ e2: { value: "sample" } }));
		const dispose = mock(async () => {});
		return {
			details,
			dispose,
			evaluate: async () => false,
			evaluateHandle: async () => ({ evaluate: details, dispose }),
			goto: mock(() => Promise.resolve()),
			title: mock(() => Promise.resolve("Test")),
			screenshot: mock((_options: { path: string }) =>
				Promise.resolve(Buffer.from("")),
			),
			locator: mock(() => ({
				click: mock(() => Promise.resolve()),
				fill: mock(() => Promise.resolve()),
				ariaSnapshotJSON: mock(() =>
					Promise.resolve([{ role: "textbox", name: "Query", ref: "e2" }]),
				),
			})),
			close: mock(() => Promise.resolve()),
		};
	}

	function makeDeps(tempPage = mockTempPage()): BenchmarkDeps {
		return {
			context: {
				newPage: mock(() => Promise.resolve(tempPage)),
			} as never,
		};
	}

	test("output contains all expected operations", async () => {
		const deps = makeDeps();
		const result = await handleBenchmark(deps, { iterations: 2 });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("goto (local)");
			expect(result.data).toContain("snapshot");
			expect(result.data).toContain("screenshot");
			expect(result.data).toContain("click");
			expect(result.data).toContain("fill");
			expect(result.data).toContain("p50:");
			expect(result.data).toContain("p95:");
			expect(result.data).toContain("p99:");
		}
	});

	test("times full snapshots for each iteration without replacing the current tab's refs", async () => {
		const page = mockTempPage();
		const refs = createRefState();
		await withRefState(refs, async () => {
			const selected = assignRefs(
				{ role: "button", name: "Current" },
				"default",
			);
			const result = await handleBenchmark(makeDeps(page), { iterations: 3 });
			expect(result).toMatchObject({
				ok: true,
				data: expect.stringContaining("3 iterations"),
			});
			expect(page.details).toHaveBeenCalledTimes(3);
			expect(page.dispose).toHaveBeenCalledTimes(3);
			expect(refs.entries).toBe(selected);
			expect(refs.generation).toBe(1);
		});
	});

	test("fails the benchmark and releases both document handles when the second preview fails", async () => {
		const page = mockTempPage();
		page.details
			.mockResolvedValueOnce({ e2: { value: "first" } })
			.mockRejectedValueOnce(new Error("preview failed"));
		const result = await handleBenchmark(makeDeps(page), { iterations: 3 });
		expect(result).toMatchObject({
			ok: false,
			error: expect.stringContaining("preview failed"),
		});
		expect(page.dispose).toHaveBeenCalledTimes(2);
		expect(page.screenshot).not.toHaveBeenCalled();
		expect(page.close).toHaveBeenCalledTimes(1);
	});

	test.each([
		"en",
		"zh-CN",
	])("returns stable operation IDs and a numeric JSON target in %s", async (language) => {
		const result = await withLanguage(language, () =>
			handleBenchmark(makeDeps(), { iterations: 2, json: true }),
		);
		expect(result).toMatchObject({ ok: true, format: "json" });
		if (result.ok) {
			expect(result.data).toEqual({
				iterations: 2,
				target: {
					metric: "p95",
					operator: "<",
					thresholdMs: 200,
					exclude: ["screenshot"],
				},
				results: ["goto", "snapshot", "screenshot", "click", "fill"].map(
					(name) => ({
						name,
						p50: expect.any(Number),
						p95: expect.any(Number),
						p99: expect.any(Number),
					}),
				),
			});
		}
	});

	test("uses a temporary page from context, not the main page", async () => {
		const tempPage = mockTempPage();
		const contextMock = {
			newPage: mock(() => Promise.resolve(tempPage)),
		};
		const deps: BenchmarkDeps = {
			context: contextMock as never,
		};

		const result = await handleBenchmark(deps, { iterations: 2 });

		expect(result.ok).toBe(true);
		// Should have created a new page from context
		expect(contextMock.newPage).toHaveBeenCalled();
		// Should have used the temp page for navigation
		expect(tempPage.goto).toHaveBeenCalled();
		// Should have closed the temp page after benchmark
		expect(tempPage.close).toHaveBeenCalled();
	});

	test("closes temporary page even when benchmark fails", async () => {
		const tempPage = {
			goto: mock(() => Promise.reject(new Error("goto failed"))),
			close: mock(() => Promise.resolve()),
		};
		const contextMock = {
			newPage: mock(() => Promise.resolve(tempPage)),
		};
		const deps: BenchmarkDeps = {
			context: contextMock as never,
		};

		const result = await handleBenchmark(deps, { iterations: 1 });

		expect(result.ok).toBe(false);
		// Must close temp page even on failure
		expect(tempPage.close).toHaveBeenCalled();
	});

	test("concurrent benchmarks use distinct temporary outputs and remove both", async () => {
		const left = mockTempPage();
		const right = mockTempPage();
		const results = await Promise.all([
			handleBenchmark(makeDeps(left), { iterations: 1 }),
			handleBenchmark(makeDeps(right), { iterations: 1 }),
		]);
		expect(results.every((result) => result.ok)).toBe(true);
		const first = left.screenshot.mock.calls[0]?.[0]?.path;
		const second = right.screenshot.mock.calls[0]?.[0]?.path;
		if (!first || !second)
			throw new Error("Benchmark did not use its screenshot output.");
		expect(first).not.toBe(second);
		expect(existsSync(dirname(first))).toBe(false);
		expect(existsSync(dirname(second))).toBe(false);
	});
});
