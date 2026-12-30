import { expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { type BrowserContext, errors, type Page } from "playwright";
import { writeCommandResponse } from "../apps/cli/src/cli/output.ts";
import { resolveConfig } from "../packages/core/src/config/session.ts";
import { ActionProgress } from "../packages/core/src/daemon/action-result.ts";
import { createSessionCommands } from "../packages/core/src/daemon/commands.ts";
import type { ServerOptions } from "../packages/core/src/daemon/execute.ts";
import type { WireRequest } from "../packages/core/src/ipc/protocol.ts";
import { createSessionPlugins } from "../packages/core/src/plugins/host.ts";
import { Operation } from "../packages/core/src/runtime/operation.ts";
import { documentFixture } from "./support/refs.ts";

// Exercise the actual planner and browser fences. Only the driver is simulated.
async function fixture(
	throttled = false,
	options?: Pick<ServerOptions, "plugins" | "networkRules">,
) {
	const touch = mock(() => {});
	const events: string[] = [];
	const completed = mock(() => [...events]);
	const driver = {
		clickFails: true,
		restore: false,
		beforeRestore: () => {},
		input: false,
		read: async (_options: { timeout: number; signal: AbortSignal }) => {},
	};
	class Locator {
		async click() {
			events.push("click");
			if (driver.clickFails) throw Error("click failed");
		}
		async evaluateAll() {
			return -1;
		}
		async ariaSnapshotJSON(options: { timeout: number; signal: AbortSignal }) {
			events.push("read");
			await driver.read(options);
			events.push("settled");
			return [{ role: "button", name: "Save", ref: "e1" }];
		}
	}
	const cdp = Object.assign(new EventEmitter(), {
		detach: async () => {},
		send: async (method: string, args?: { enabled: boolean }) => {
			if (method === "Emulation.setFocusEmulationEnabled") {
				events.push(args?.enabled ? "focus" : "restore");
				if (!args?.enabled) driver.beforeRestore();
				if (!args?.enabled && driver.restore) throw Error("restore failed");
			}
			return {};
		},
	});
	const context = Object.assign(new EventEmitter(), {
		browser: () => null,
		pages: () => [page],
		newCDPSession: async () => cdp,
	}) as unknown as BrowserContext;
	const page = Object.assign(new EventEmitter(), {
		context: () => context,
		url: () => "about:blank",
		isClosed: () => false,
		opener: async () => null,
		keyboard: {
			down: async () => {
				events.push("down");
				if (driver.input) throw Error("down failed");
			},
			up: async () => {
				events.push("up");
			},
		},
		// Real Playwright locators are objects with methods on their prototype.
		// Plain records are serialized data and bypass the browser call boundary.
		locator: () => new Locator(),
		evaluate: async () => false,
		evaluateHandle: async () => documentFixture(),
		title: async () => {
			events.push("title");
			return "fixture";
		},
	}) as unknown as Page;
	const changed = mock(() => {});
	const commands = createSessionCommands(
		{ page, context, config: null, sessionName: "test" },
		{ markUsed: touch, ...options },
		() => {},
		changed,
	);
	await commands.restore();
	changed.mockClear();
	async function run(call: WireRequest, timeout?: number) {
		const plan = commands.plan(await commands.decode({ json: true, ...call }));
		if ("response" in plan) return plan.response;
		const invoke = "select" in plan ? plan.bind(plan.select()) : plan.run;
		const work = new Operation().start(
			undefined,
			timeout,
			(signal, executionDeadline) =>
				invoke({ signal, executionDeadline, bindAction: () => completed }),
		);
		try {
			return await work.result;
		} finally {
			await work.settled;
		}
	}
	if (throttled)
		await run({ command: "tab keep", input: { mode: "throttled" } });
	events.length = 0;
	completed.mockClear();
	return { run, driver, commands, events, touch, changed, completed };
}

test("a cancelled action cannot confirm, a confirmed action keeps its first receipt", () => {
	const cancelled = new AbortController();
	const action = new ActionProgress();
	action.bind("tab");
	action.start();
	const value = { ok: true as const, data: "saved" };
	const failure = { ok: false as const, error: "timeout" };
	const confirmed = action.confirm(value, cancelled.signal);
	if (!confirmed) throw Error("missing action time");
	expect(confirmed.completedAt).toBeGreaterThanOrEqual(confirmed.startedAt);
	expect(
		action.confirm({ ...value, data: "later" }, cancelled.signal),
	).toBeUndefined();
	cancelled.abort();
	expect(action.receipt(failure)).toMatchObject({
		report: { data: { action: { status: "completed" }, result: "saved" } },
	});
	const late = new ActionProgress();
	late.start();
	expect(late.confirm(value, cancelled.signal)).toBeUndefined();
	expect(late.receipt(failure)).toMatchObject({
		report: { data: { action: { status: "unknown" } } },
	});
});

test("a deadline during focus recovery keeps the completed action and skips observation", async () => {
	const { commands, driver, completed } = await fixture(true);
	try {
		const plan = commands.plan(
			await commands.decode({
				command: "keydown",
				input: { key: "Shift" },
				json: true,
				observe: true,
			}),
		);
		if (!("select" in plan)) throw Error("expected page action");
		const controller = new AbortController();
		let atDeadline: unknown;
		driver.beforeRestore = () => {
			controller.abort();
			atDeadline = plan.action?.receipt({ ok: false, error: "expired" });
		};
		await plan
			.bind(plan.select())({
				signal: controller.signal,
				bindAction: () => completed,
			})
			.catch((error) => {
				if (error !== controller.signal.reason) throw error;
			});
		expect(completed).toHaveBeenCalledTimes(1);
		expect(atDeadline).toMatchObject({
			report: {
				data: {
					action: { status: "completed" },
					observation: { status: "skipped" },
				},
			},
		});
	} finally {
		await commands.close();
	}
});

test("steps require an action target before admission", async () => {
	const { commands, touch, events, completed } = await fixture();
	try {
		for (const request of [
			{ command: "tab list" },
			{ command: "video list" },
			{ command: "video start" },
			{ command: "dialog accept" },
			{ command: "frame list" },
			{ command: "benchmark" },
			{ command: "seo", input: { url: "https://example.test" } },
		]) {
			const plan = commands.plan(
				await commands.decode({ ...request, step: "Inspect" }),
			);
			expect(plan).toMatchObject({
				response: { ok: false, code: "INVALID_ARGUMENTS" },
			});
		}
		const read = commands.plan(
			await commands.decode({ command: "seo", step: "Inspect" }),
		);
		expect("select" in read).toBe(true);
		expect(events).toEqual([]);
		expect(touch).not.toHaveBeenCalled();
		expect(completed).not.toHaveBeenCalled();
	} finally {
		await commands.close();
	}
});

test("plugin actions confirm only after the host commits configuration", async () => {
	const entry = join(import.meta.dir, "../packages/headers/src/index.ts");
	const config = await resolveConfig(
		{ plugins: [{ id: "headers", enabled: true, entry }] },
		import.meta.dir,
	);
	const persist = mock(async () => {}).mockRejectedValueOnce(
		Error("write rejected"),
	);
	const plugins = await createSessionPlugins(config, persist);
	const { run, commands, completed } = await fixture(false, {
		plugins,
		networkRules: { forPlugin: () => ({ replace: async () => {} }) },
	});
	try {
		const replace = {
			command: "plugin headers replace",
			input: { header: ["x-action=fixture"] },
			step: "Change headers",
		};
		expect(await run(replace)).toMatchObject({
			ok: false,
			error: expect.stringContaining("write rejected"),
		});
		expect(persist).toHaveBeenCalledTimes(1);
		expect(await run({ command: "plugin headers list" })).toMatchObject({
			ok: true,
			data: { names: [], version: 1 },
		});
		expect(
			await run({ command: "plugin headers list", step: "Inspect" }),
		).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
		expect(completed).not.toHaveBeenCalled();
		expect(await run(replace)).toMatchObject({
			ok: true,
			data: { names: ["x-action"] },
		});
		expect(persist).toHaveBeenCalledTimes(2);
		expect(completed).toHaveBeenCalledTimes(1);
	} finally {
		await commands.close();
		await plugins.cleanup();
	}
});

test("text commands confirm exactly once before input recovery", async () => {
	const { run, driver, completed, commands } = await fixture(true);
	try {
		driver.restore = true;
		expect(
			await run({ command: "keydown", input: { key: "Shift" }, json: false }),
		).toMatchObject({
			ok: false,
			code: "TAB_KEEP_ROLLBACK_FAILED",
		});
		expect(completed).toHaveBeenCalledTimes(1);
		expect(completed.mock.results[0]?.value).toEqual(["focus", "down"]);
	} finally {
		await commands.close();
	}
});

test("session-wide commands check explicit tabs and reject unsupported page guards", async () => {
	const { run, commands, touch } = await fixture();
	try {
		const list = await run({ command: "tab list" });
		if (!list.ok) throw Error(list.error);
		const [{ tabId }] = list.data as [{ tabId: string }];
		expect(await run({ command: "tab list", tab: tabId })).toEqual(list);
		expect(await run({ command: "video status", tab: tabId })).toMatchObject({
			ok: true,
		});
		for (const command of [
			"tab list",
			"video status",
			"trace status",
			"screenshot count",
			"cookies get",
			"clipboard read",
		]) {
			await expect(run({ command, tab: "t-missing" })).rejects.toMatchObject({
				code: "TAB_GONE",
				exitCode: 2,
			});
			for (const option of [
				{ snapshotId: "s-stale" },
				{ inputHold: crypto.randomUUID() },
			]) {
				const attempt = await run({ command, ...option }).catch(
					(error) => error,
				);
				expect(attempt, command).toMatchObject({
					code: "INVALID_ARGUMENTS",
					exitCode: 2,
				});
			}
		}
		expect(
			await run({ command: "dialog status", inputHold: crypto.randomUUID() }),
		).toMatchObject({ code: "INVALID_ARGUMENTS" });
		expect(
			await run({
				command: "dialog status",
				input: { actionId: "a-old" },
				snapshotId: "s-stale",
			}),
		).toMatchObject({ code: "INVALID_ARGUMENTS" });
		expect(touch).not.toHaveBeenCalled();
		for (const command of [
			"offline on",
			"offline off",
			"tab new",
			"trace start",
			"trace stop",
			"video stop",
			"video clean",
		]) {
			for (const tab of [tabId, "t-missing"]) {
				expect(await run({ command, tab }), command).toMatchObject({
					ok: false,
					code: "INVALID_ARGUMENTS",
					exitCode: 2,
					error: expect.stringContaining("--tab"),
				});
			}
			for (const option of [
				{ snapshotId: "s-stale" },
				{ inputHold: crypto.randomUUID() },
			])
				expect(await run({ command, ...option })).toMatchObject({
					code: "INVALID_ARGUMENTS",
					exitCode: 2,
				});
		}
		expect(touch).not.toHaveBeenCalled();
		await expect(
			run({
				command: "clipboard read",
				input: { system: true, origin: "https://example.test" },
				snapshotId: "s-stale",
			}),
		).rejects.toMatchObject({ code: "STALE_REF" });
	} finally {
		await commands.close();
	}
});

test("invalid input cannot focus the page, mark usage or consume a snapshot ID", async () => {
	const { run, touch, events, commands, changed } = await fixture();
	try {
		const result = await run({ command: "snapshot" });
		if (!result.ok) throw Error(result.error);
		const { snapshotId } = result.data as { snapshotId: string };
		expect(snapshotId).toStartWith("s-");
		touch.mockClear();
		events.length = 0;
		expect(
			await run({
				command: "scroll",
				input: { target: "top", distanceOrY: 1 },
			}),
		).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
		expect(events).toEqual([]);
		expect(touch).not.toHaveBeenCalled();
		expect(await run({ command: "title", snapshotId })).toMatchObject({
			ok: true,
		});
		expect(changed).not.toHaveBeenCalled();
	} finally {
		await commands.close();
	}
});

test.each([
	["driver exception", true],
	["completed action", false],
] as const)("recovery preserves %s and drains the undeliverable hold", async (_name, fails) => {
	const { run, driver, events, commands } = await fixture(true);
	try {
		driver.restore = true;
		driver.input = fails;
		const attempt = run({
			command: "keydown",
			input: { key: "Shift" },
			observe: true,
		});
		if (fails)
			await expect(attempt).rejects.toThrow(/down failed[\s\S]*restore failed/);
		else {
			const response = await attempt;
			expect(response).toMatchObject({
				ok: false,
				code: "TAB_KEEP_ROLLBACK_FAILED",
				error: expect.stringContaining("Do not repeat"),
				report: {
					data: {
						action: { status: "completed" },
						observation: {
							status: "skipped",
							network: { requestIds: [], waitedMs: 0 },
						},
					},
				},
			});
			const exitCode = process.exitCode ?? 0;
			const out = spyOn(process.stdout, "write").mockReturnValue(true);
			const err = spyOn(process.stderr, "write").mockReturnValue(true);
			try {
				expect(await writeCommandResponse("keydown", response, {})).toBe(false);
				expect(process.exitCode).toBe(1);
				expect(JSON.parse(String(out.mock.calls[0]?.[0])).action.status).toBe(
					"completed",
				);
				expect(err).toHaveBeenCalledWith(
					expect.stringMatching(/TAB_KEEP_ROLLBACK_FAILED: .*Do not repeat/),
				);
				expect(
					await writeCommandResponse("keydown", response, { json: true }),
				).toBe(false);
				expect(JSON.parse(String(out.mock.calls[1]?.[0]))).toMatchObject({
					kind: "action",
					ok: false,
					data: { action: { status: "completed" } },
					error: { code: "TAB_KEEP_ROLLBACK_FAILED" },
				});
			} finally {
				out.mockRestore();
				err.mockRestore();
				process.exitCode = exitCode;
			}
		}
		expect(events).toEqual(["focus", "down", "restore", "up"]);
		expect(await run({ command: "title" })).toMatchObject({ ok: true });
		await expect(
			run({ command: "keydown", input: { key: "Alt" } }),
		).rejects.toMatchObject({ code: "TAB_NOT_ACTIVE" });
	} finally {
		await commands.close();
	}
});

test("a returned failure and failed focus restoration both reach the caller", async () => {
	const { run, driver, events, commands, completed } = await fixture(true);
	try {
		driver.restore = true;
		const response = await run({
			command: "click",
			input: { selector: "@e999" },
		});
		expect(response).toMatchObject({
			ok: false,
			code: "STALE_REF",
			error: expect.stringMatching(/Unknown ref[\s\S]*restore failed/),
		});
		expect(events).toEqual(["focus", "restore"]);
		expect(completed).not.toHaveBeenCalled();
	} finally {
		await commands.close();
	}
});

test("a returned input failure retires an existing hold before the next command", async () => {
	const { run, commands, events } = await fixture(true);
	try {
		const press = await run({ command: "keydown", input: { key: "Shift" } });
		if (!press.ok) throw Error(press.error);
		const { inputHold } = press.data as { inputHold: string };
		expect(inputHold).toBeString();
		events.length = 0;
		expect(
			await run({ command: "click", input: { selector: "button" }, inputHold }),
		).toMatchObject({ ok: false, error: "click failed" });
		expect(events).toEqual(["focus", "click", "restore", "up"]);
		expect(await run({ command: "title" })).toMatchObject({ ok: true });
		await expect(run({ command: "title", inputHold })).rejects.toMatchObject({
			code: "INPUT_HOLD_NOT_FOUND",
		});
	} finally {
		await commands.close();
	}
});

test("an expired observation keeps the completed action and releases its driver read", async () => {
	const { driver, run, commands, events, completed } = await fixture();
	const pending = Promise.withResolvers<void>();
	driver.clickFails = false;
	driver.read = () => pending.promise;
	try {
		const result = await run(
			{ command: "click", input: { selector: "button" }, observe: true },
			700,
		);
		expect(result).toMatchObject({
			ok: true,
			data: {
				action: { status: "completed" },
				observation: {
					status: "timeout",
					network: {
						requests: 0,
						requestIds: [],
						truncated: false,
						settled: true,
					},
				},
			},
		});
		expect(events.filter((event) => event === "click")).toHaveLength(1);
		expect(events).toContain("read");
		expect(completed).toHaveBeenCalledTimes(1);
		expect(await run({ command: "title" })).toMatchObject({ ok: true });
		expect(events).not.toContain("settled");
	} finally {
		pending.resolve();
		await commands.close();
	}
});

test("a native snapshot timeout uses the observation budget and never replays the action", async () => {
	const { driver, run, commands, events } = await fixture();
	driver.clickFails = false;
	const read = mock(
		async (_options: { timeout: number; signal: AbortSignal }) => {
			throw new errors.TimeoutError("snapshot expired");
		},
	);
	driver.read = read;
	try {
		const result = await run(
			{ command: "click", input: { selector: "button" }, observe: true },
			45_000,
		);
		expect(result).toMatchObject({
			ok: true,
			data: {
				action: { status: "completed" },
				observation: {
					status: "timeout",
					network: {
						requests: 0,
						requestIds: [],
						truncated: false,
						settled: true,
					},
				},
			},
		});
		expect(events.filter((event) => event === "click")).toHaveLength(1);
		const options = read.mock.calls[0]?.[0];
		expect(options?.timeout).toBeGreaterThan(3000);
		expect(options?.timeout).toBeLessThanOrEqual(4750);
		expect(options?.signal).toBeInstanceOf(AbortSignal);
		expect(await run({ command: "title" })).toMatchObject({ ok: true });
	} finally {
		await commands.close();
	}
});
