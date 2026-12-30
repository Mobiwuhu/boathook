import { describe, expect, mock, spyOn, test } from "bun:test";
import type { DocumentHandle } from "../packages/core/src/browser/document.ts";
import {
	clearRefs,
	createRefState,
	publishRefs,
	withRefState,
} from "../packages/core/src/browser/refs.ts";
import type { DocumentRoot } from "../packages/core/src/browser/tabs.ts";
import { handleWait } from "../packages/core/src/commands/wait.ts";
import { assignRefs } from "./support/refs.ts";

function within(ms: number, signal?: AbortSignal) {
	return { executionDeadline: performance.now() + ms, signal };
}

function fixture() {
	const waitFor = mock(async (_options: object) => {});
	const waitForLoadState = mock(async (_state: string, _options: object) => {});
	const innerText = mock(
		async (_selector: string, _options: object) => "Exact   spacing",
	);
	const evaluate = mock(
		async (
			_expression: unknown,
			_arg: unknown,
			_options: object,
			_isolated: boolean,
		): Promise<boolean | { error: string }> => true,
	);
	const count = mock(async () => 1);
	const locator = mock((_selector: string) => ({
		waitFor,
		count,
		evaluate,
	}));
	const url = mock(() => "https://example.com/one/two?tag=*");
	const target = mock(
		() =>
			({
				locator,
				waitForLoadState,
				innerText,
				url,
			}) as unknown as DocumentRoot,
	);
	return {
		target,
		waitFor,
		count,
		waitForLoadState,
		evaluate,
		innerText,
		locator,
		url,
	};
}

describe("wait", () => {
	test("requires exactly one mode and rejects options outside their mode", async () => {
		const { target } = fixture();
		for (const [operand, options] of [
			[undefined, {}],
			["#ready", { text: "ready" }],
			[undefined, { text: "ready", url: "example" }],
			["2", { state: "attached" }],
			[undefined, { state: "hidden", load: "load" }],
			[undefined, { fn: " ", urlMatch: "regex" }],
			["-1", {}],
			["1.5", {}],
			["99999999999", {}],
			[" ", {}],
			[undefined, { fn: " " }],
		] as [string | undefined, Parameters<typeof handleWait>[2]][]) {
			expect(
				await handleWait(target, operand, options, within(100)),
			).toMatchObject({
				code: "INVALID_ARGUMENTS",
				exitCode: 2,
			});
		}
		expect(target).not.toHaveBeenCalled();
	});

	test("defaults to visible and forwards each selector wait state", async () => {
		const { target, locator, waitFor } = fixture();
		expect(await handleWait(target, "visible", {}, within(100))).toEqual({
			ok: true,
			data: 'Element "visible" is visible',
		});
		for (const state of ["hidden", "attached", "detached"] as const) {
			expect(
				await handleWait(target, "#ready", { state }, within(100), {
					json: true,
				}),
			).toEqual({
				ok: true,
				format: "json",
				data: { waited: "selector", selector: "#ready", state },
			});
		}
		expect(locator).toHaveBeenNthCalledWith(1, "visible");
		expect(waitFor.mock.calls.map(([options]) => options)).toEqual(
			["visible", "hidden", "attached", "detached"].map((state) => ({
				state,
				timeout: expect.any(Number),
			})),
		);
	});

	test("resolves references and reports stale references", async () => {
		const { target, locator, count } = fixture();
		clearRefs();
		try {
			assignRefs([{ role: "button", name: "Ready" }], "default");
			expect(await handleWait(target, "@e1", {}, within(100))).toMatchObject({
				ok: true,
			});
			expect(locator).toHaveBeenCalledWith(expect.stringMatching(/^aria-ref=/));
			expect(
				await handleWait(target, "@e99", { state: "hidden" }, within(100)),
			).toMatchObject({ code: "STALE_REF" });
			count.mockResolvedValue(0);
			expect(
				await handleWait(target, "@e1", { state: "detached" }, within(100)),
			).toMatchObject({ code: "STALE_REF" });
		} finally {
			clearRefs();
		}
	});

	test("navigation during a wait invalidates the original ref", async () => {
		const { target, waitFor } = fixture();
		const state = createRefState();
		await withRefState(state, async () => {
			const entries = assignRefs(
				[{ role: "button", name: "Ready" }],
				"default",
			);
			const ref = entries.keys().next().value;
			expect(ref).toBeDefined();
			const oldDocument = {
				evaluate: async () => false,
				dispose: async () => {},
			} as unknown as DocumentHandle;
			publishRefs(entries, [oldDocument]);
			waitFor.mockImplementationOnce(async () => {
				state.navigation++;
			});
			expect(
				await handleWait(target, ref, { state: "detached" }, within(200)),
			).toMatchObject({
				code: "STALE_REF",
				error: expect.stringContaining("stale after navigation"),
			});
		});
	});

	test("uses case-sensitive substrings, anchored asterisk globs and explicit regexes", async () => {
		const { target, url } = fixture();
		for (const options of [
			{ url: "example.com/one" },
			{ url: "https://*.com/*?tag=*" },
			{ url: "*example*two*" },
			{ url: "*", urlMatch: "substring" },
			{ url: "/one/[^/]+[?]tag=[*]$", urlMatch: "regex" },
		] as const) {
			expect(
				await handleWait(target, undefined, options, within(100), {
					json: true,
				}),
			).toMatchObject({ ok: true, data: { url: url() } });
		}
		for (const options of [
			{ url: "example.com", urlMatch: "glob" },
			{ url: "**/two" },
			{ url: "ONE" },
			{ url: "https://example.*example.com/one/two?tag=*" },
		] as const) {
			expect(
				await handleWait(target, undefined, options, within(20)),
			).toMatchObject({
				code: "WAIT_TIMEOUT",
			});
		}
		expect(
			await handleWait(
				target,
				undefined,
				{ url: "[", urlMatch: "regex" },
				within(100),
			),
		).toMatchObject({ code: "INVALID_ARGUMENTS" });
	});

	test("passes load state, text and expressions to the bound document", async () => {
		const { target, waitForLoadState, innerText, evaluate } = fixture();
		for (const load of ["load", "domcontentloaded", "networkidle"] as const)
			expect(
				await handleWait(target, undefined, { load }, within(100)),
			).toMatchObject({
				ok: true,
			});
		expect(waitForLoadState.mock.calls.map(([state]) => state)).toEqual([
			"load",
			"domcontentloaded",
			"networkidle",
		]);
		expect(
			await handleWait(
				target,
				undefined,
				{ text: "Exact   spacing" },
				within(100),
			),
		).toMatchObject({ ok: true });
		expect(innerText).toHaveBeenCalledWith("body", {
			timeout: expect.any(Number),
		});
		expect(
			await handleWait(
				target,
				undefined,
				{ fn: "window.ready === true" },
				within(100),
			),
		).toMatchObject({ ok: true });
		expect(evaluate).toHaveBeenLastCalledWith(
			expect.any(Function),
			{
				source: "window.ready === true",
				synchronousExpressionRequired: expect.any(String),
			},
			{ timeout: expect.any(Number), isolatedContext: false },
		);
	});

	test("distinguishes a timeout, expression failure, and cancellation", async () => {
		const { target, evaluate } = fixture();
		evaluate.mockResolvedValueOnce({
			error: "SyntaxError: invalid expression",
		});
		expect(
			await handleWait(target, undefined, { fn: "(" }, within(100)),
		).toMatchObject({
			code: "WAIT_EXPRESSION_ERROR",
			error: expect.stringContaining("SyntaxError"),
		});
		evaluate.mockResolvedValue(false);
		expect(
			await handleWait(target, undefined, { fn: "false" }, within(35)),
		).toMatchObject({ code: "WAIT_TIMEOUT" });
		const cancellation = new AbortController();
		const running = handleWait(
			target,
			undefined,
			{ fn: "false" },
			within(500, cancellation.signal),
		);
		cancellation.abort();
		const calls = evaluate.mock.calls.length;
		expect(await running).toMatchObject({ code: "WAIT_CANCELLED" });
		expect(evaluate).toHaveBeenCalledTimes(calls);
	});

	test("delay is cancellable and shares the command budget", async () => {
		const { target } = fixture();
		expect(await handleWait(target, "0", {}, within(100))).toEqual({
			ok: true,
			data: "Waited 0ms",
		});
		expect(await handleWait(target, "100", {}, within(20))).toMatchObject({
			code: "WAIT_TIMEOUT",
		});
		const cancellation = new AbortController();
		const running = handleWait(
			target,
			"1000",
			{},
			within(5000, cancellation.signal),
		);
		cancellation.abort();
		expect(await running).toMatchObject({ code: "WAIT_CANCELLED" });
		expect(target).not.toHaveBeenCalled();
	});

	test("a stalled locator cannot outrun the condition deadline or restart after it", async () => {
		const { target, waitFor } = fixture();
		const late = Promise.withResolvers<void>();
		waitFor.mockImplementationOnce(() => late.promise);
		const outer = new AbortController();
		const guard = setTimeout(() => {
			outer.abort();
			late.resolve();
		}, 400);
		try {
			expect(
				await handleWait(target, "#busy", {}, within(80, outer.signal)),
			).toMatchObject({ code: "WAIT_TIMEOUT", exitCode: 3 });
			expect(outer.signal.aborted).toBe(false);
			late.reject(new Error("late driver rejection"));
			await Bun.sleep(0);
			expect(waitFor).toHaveBeenCalledTimes(1);
		} finally {
			clearTimeout(guard);
			late.resolve();
		}
	});

	test("caller cancellation wins while a locator is stalled", async () => {
		const { target, waitFor } = fixture();
		const late = Promise.withResolvers<void>();
		waitFor.mockImplementationOnce(() => late.promise);
		const caller = new AbortController();
		const result = handleWait(target, "#busy", {}, within(500, caller.signal));
		caller.abort();
		late.resolve();
		expect(await result).toMatchObject({ code: "WAIT_CANCELLED" });
		expect(waitFor).toHaveBeenCalledTimes(1);
	});

	test("returns the condition timeout when a false probe uses the remaining wait time", async () => {
		const { target, evaluate } = fixture();
		const cancellation = new AbortController();
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		let outerDeadline: ReturnType<typeof setTimeout> | undefined;
		try {
			evaluate.mockImplementationOnce(async () => {
				// Chrome used the last 90 ms of the 100 ms command budget.
				now = 90;
				outerDeadline = setTimeout(() => cancellation.abort(), 10);
				return false;
			});
			expect(
				await handleWait(
					target,
					undefined,
					{ fn: "false" },
					within(100, cancellation.signal),
				),
			).toMatchObject({ code: "WAIT_TIMEOUT" });
			expect(evaluate).toHaveBeenCalledTimes(1);
		} finally {
			clearTimeout(outerDeadline);
			clock.mockRestore();
		}
	});
});
