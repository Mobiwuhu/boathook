import { expect, test } from "bun:test";
import type { CDPSession, Page } from "playwright";
import { BrowserEnvironment } from "../packages/core/src/browser/environment.ts";

import { InputHolds } from "../packages/core/src/browser/input-holds.ts";

async function setup(keyboard?: Partial<Page["keyboard"]>) {
	const calls: Array<[string, unknown]> = [];
	const page = { isClosed: () => false, keyboard } as Page;
	const rejected: string[] = [];
	let focused = false;
	const cdp = {
		once() {},
		async send(method: string, args?: { expression?: string }) {
			calls.push([method, args]);
			if (method === rejected[0]) {
				rejected.shift();
				throw new Error(`CDP failure: ${method}`);
			}
			return {
				result: {
					value:
						args?.expression === "document.visibilityState"
							? "hidden"
							: focused,
				},
			};
		},
	} as unknown as CDPSession;
	const environment = new BrowserEnvironment();
	await environment.attach(page, cdp);
	expect(calls.splice(0)).toEqual([
		["Emulation.setFocusEmulationEnabled", { enabled: true }],
	]);
	return {
		calls,
		page,
		controls: environment.forPage(page),
		environment,
		cdp,
		setFocused: (value: boolean) => {
			focused = value;
		},
		failNext: (method: string) => {
			rejected.push(method);
		},
	};
}

test("default live mode does not toggle focus for input", async () => {
	const { calls, controls } = await setup();
	await expect(controls.withInputFocus(() => "sent")).resolves.toEqual({
		value: "sent",
	});
	expect(calls).toEqual([]);
});

test("tab policy suspends tasks and restores native scheduling in order", async () => {
	const { calls, controls } = await setup();
	await expect(controls.setKeep("live")).resolves.toMatchObject({
		focusEmulated: true,
	});
	expect(calls.splice(0)).toEqual([
		["Page.setWebLifecycleState", { state: "active" }],
		["Emulation.setFocusEmulationEnabled", { enabled: true }],
	]);
	await expect(controls.setKeep("frozen")).resolves.toMatchObject({
		frozen: true,
	});
	expect(calls.splice(0)).toEqual([
		["Emulation.setFocusEmulationEnabled", { enabled: false }],
		[
			"Runtime.evaluate",
			{ expression: "document.visibilityState", returnByValue: true },
		],
		["Page.setWebLifecycleState", { state: "frozen" }],
	]);
	await expect(controls.setKeep("throttled")).resolves.toMatchObject({
		nativeThrottling: true,
	});
	expect(calls).toEqual([
		["Page.setWebLifecycleState", { state: "active" }],
		["Emulation.setFocusEmulationEnabled", { enabled: false }],
	]);
});

test("foregrounding resumes a frozen tab once and preserves an explicit live policy", async () => {
	const { calls, controls } = await setup();
	await controls.setKeep("frozen");
	calls.length = 0;
	await controls.resumeForForeground();
	await controls.resumeForForeground();
	expect(calls.splice(0)).toEqual([
		["Page.setWebLifecycleState", { state: "active" }],
		["Emulation.setFocusEmulationEnabled", { enabled: false }],
	]);
	await controls.setKeep("live");
	calls.length = 0;
	await controls.resumeForForeground();
	await controls.withInputFocus(() => true);
	expect(calls).toEqual([]);
});

test("a partial freeze restores the previous focus emulation", async () => {
	const { calls, controls, failNext } = await setup();
	await controls.setKeep("live");
	calls.length = 0;
	failNext("Page.setWebLifecycleState");
	await expect(controls.setKeep("frozen")).rejects.toThrow("CDP failure");
	expect(calls.slice(-2)).toEqual([
		["Page.setWebLifecycleState", { state: "active" }],
		["Emulation.setFocusEmulationEnabled", { enabled: true }],
	]);
});

test("a focused foreground page can receive input without focus emulation", async () => {
	const { calls, controls, setFocused } = await setup();
	await controls.setKeep("throttled");
	calls.length = 0;
	setFocused(true);
	await expect(controls.withInputFocus(() => "sent")).resolves.toEqual({
		value: "sent",
	});
	expect(calls.map(([method]) => method)).toEqual(["Runtime.evaluate"]);
});

test("temporary focus follows the input lifetime on success, failure and restoration failure", async () => {
	const { calls, controls, failNext } = await setup();
	await controls.setKeep("throttled");
	calls.length = 0;
	await expect(
		controls.withInputFocus(() => {
			throw new Error("input failed");
		}),
	).rejects.toThrow("input failed");
	expect(calls.splice(0).slice(1)).toEqual([
		["Emulation.setFocusEmulationEnabled", { enabled: true }],
		["Emulation.setFocusEmulationEnabled", { enabled: false }],
	]);
	await expect(
		controls.withInputFocus(() => {
			failNext("Emulation.setFocusEmulationEnabled");
			return "sent";
		}),
	).resolves.toMatchObject({
		value: "sent",
		recovery: { code: "TAB_KEEP_ROLLBACK_FAILED" },
	});
	await controls.setKeep("throttled");
	await expect(
		controls.withInputFocus(() => {
			failNext("Emulation.setFocusEmulationEnabled");
			throw new Error("input failed");
		}),
	).rejects.toThrow(/input failed[\s\S]*restore background scheduling/);
	await expect(controls.withInputFocus(() => true)).rejects.toMatchObject({
		code: "TAB_NOT_ACTIVE",
	});
	await controls.setKeep("live");
	calls.length = 0;
	expect(await controls.withInputFocus(() => 42)).toEqual({ value: 42 });
	expect(calls).toEqual([]);
});

test("all temporary modifiers and focus recover in reverse order even when a release fails", async () => {
	const events: string[] = [];
	const { controls, calls, failNext } = await setup({
		down: async (key) => {
			events.push(`down ${key}`);
		},
		up: async (key) => {
			events.push(`up ${key}`);
			if (key === "Shift") throw Error("key release");
		},
	});
	await controls.setKeep("throttled");
	calls.length = 0;
	const result = await controls.withInputFocus(() => {
		failNext("Emulation.setFocusEmulationEnabled");
		return "clicked";
	}, ["Alt", "Shift"]);
	expect(events).toEqual(["down Alt", "down Shift", "up Shift", "up Alt"]);
	expect(result.value).toBe("clicked");
	expect(result.recovery?.message).toMatch(
		/key release[\s\S]*restore background scheduling/,
	);
	expect(calls.at(-1)).toEqual([
		"Emulation.setFocusEmulationEnabled",
		{ enabled: false },
	]);
	await controls.setKeep("live");
	await expect(controls.withInputFocus(() => true)).rejects.toMatchObject({
		code: "INPUT_CLEANUP_FAILED",
	});
});

test.each([
	"touch",
	"drag",
] as const)("failed %s cancellation fences later input even after focus resumes", async (type) => {
	const { page, controls, failNext, calls } = await setup({
		press: async () => {
			throw Error("escape failed");
		},
	});
	const holds = new InputHolds(
		() => {},
		(run) => run(),
	);
	const signal = new AbortController().signal;
	const run = (act: () => Promise<unknown>) =>
		holds.run(page, undefined, signal, () => controls.withInputFocus(act));
	if (type === "touch") {
		failNext("Input.dispatchTouchEvent");
		failNext("Input.dispatchTouchEvent");
	}
	const result = run(() =>
		type === "touch"
			? controls.touch({ start: { x: 1, y: 1 } })
			: holds.forPage(page, page, "tab", signal).drag(async () => {
					throw Error("drag failed");
				}),
	);
	await expect(result).rejects.toThrow(
		type === "touch"
			? /CDP failure[\s\S]*Touch cancellation failed/
			: /drag failed[\s\S]*escape failed/,
	);
	await controls.setKeep("live");
	const count = calls.length;
	await expect(run(async () => true)).rejects.toMatchObject({
		code: "INPUT_CLEANUP_FAILED",
	});
	expect(calls).toHaveLength(count);
	const fresh = await setup();
	await expect(fresh.controls.withInputFocus(() => true)).resolves.toEqual({
		value: true,
	});
});

test.concurrent("a lost modifier press does not send a speculative release or admit further input", async () => {
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const calls: string[] = [];
	const { environment, page, controls } = await setup({
		down: async () => {
			started.resolve();
			await reply.promise;
		},
		up: async () => {
			calls.push("up");
		},
	});
	const stop = new AbortController();
	const pending = environment
		.forPage(page, stop.signal)
		.withInputFocus(() => calls.push("click"), ["Shift"]);
	await started.promise;
	stop.abort();
	await expect(pending).rejects.toMatchObject({ code: "INPUT_CLEANUP_FAILED" });
	reply.resolve();
	await expect(
		controls.withInputFocus(() => calls.push("next")),
	).rejects.toMatchObject({ code: "INPUT_CLEANUP_FAILED" });
	expect(calls).toEqual([]);
});

test.concurrent("lost touch and cancellation replies cannot keep the command draining", async () => {
	const { environment, page, cdp, controls } = await setup();
	const stop = new AbortController();
	const events: string[] = [];
	cdp.send = (async (_method: string, params: { type: string }) => {
		events.push(params.type);
		stop.abort();
		await new Promise(() => {});
	}) as CDPSession["send"];
	const current = environment.forPage(page, stop.signal);
	await expect(
		current.withInputFocus(() => current.touch({ start: { x: 0, y: 0 } })),
	).rejects.toMatchObject({ code: "INPUT_CLEANUP_FAILED" });
	expect(events).toEqual(["touchStart", "touchCancel"]);
	await expect(controls.withInputFocus(() => true)).rejects.toMatchObject({
		code: "INPUT_CLEANUP_FAILED",
	});
});

test("successful touch cancellation permits new input", async () => {
	const { controls, failNext } = await setup();
	failNext("Input.dispatchTouchEvent");
	await expect(
		controls.withInputFocus(() => controls.touch({ start: { x: 0, y: 0 } })),
	).rejects.toThrow("CDP failure");
	await expect(controls.withInputFocus(() => true)).resolves.toEqual({
		value: true,
	});
});

test("failed policy rollback reports both errors and permits resuming the tab", async () => {
	const { controls, failNext } = await setup();
	failNext("Emulation.setFocusEmulationEnabled");
	failNext("Page.setWebLifecycleState");
	await expect(controls.setKeep("frozen")).rejects.toThrow(
		/Emulation.setFocusEmulationEnabled[\s\S]*Page.setWebLifecycleState/,
	);
	await controls.resumeForForeground();
	await expect(controls.withInputFocus(() => true)).resolves.toEqual({
		value: true,
	});
});
