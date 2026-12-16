import { expect, test } from "bun:test";
import type { CDPSession, Page } from "playwright";
import { BrowserEnvironment } from "../packages/core/src/browser/environment.ts";

async function setup(keyboard?: Partial<Page["keyboard"]>) {
	const calls: Array<[string, unknown]> = [];
	const page = { isClosed: () => false, keyboard } as Page;
	let reject: string | undefined;
	const cdp = {
		once() {},
		async send(method: string, args: unknown) {
			calls.push([method, args]);
			if (method === reject) {
				reject = undefined;
				throw new Error("CDP failure");
			}
			return { result: { value: "hidden" } };
		},
	} as unknown as CDPSession;
	const environment = new BrowserEnvironment();
	await environment.attach(page, cdp);
	return {
		calls,
		controls: environment.forPage(page),
		failNext: (method: string) => {
			reject = method;
		},
	};
}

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

test("temporary focus follows the input lifetime on success, failure and restoration failure", async () => {
	const { calls, controls, failNext } = await setup();
	await expect(
		controls.withInputFocus(() => {
			throw new Error("input failed");
		}),
	).rejects.toThrow("input failed");
	expect(calls.splice(0)).toEqual([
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
