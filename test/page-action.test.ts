import { expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type BrowserContext, errors, type Page } from "playwright";
import { writeCommandResponse } from "../apps/cli/src/cli/output.ts";
import { createSessionCommands } from "../packages/core/src/daemon/commands.ts";
import type { WireRequest } from "../packages/core/src/ipc/protocol.ts";
import { Operation } from "../packages/core/src/runtime/operation.ts";
import { documentFixture } from "./support/refs.ts";

// Exercise the actual planner and browser fences. Only the driver is simulated.
async function fixture(throttled = false) {
	const touch = mock(() => {});
	const events: string[] = [];
	const driver = {
		clickFails: true,
		restore: false,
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
		send: async (method: string, args?: { enabled: boolean }) => {
			if (method === "Emulation.setFocusEmulationEnabled") {
				events.push(args?.enabled ? "focus" : "restore");
				if (!args?.enabled && driver.restore) throw Error("restore failed");
			}
			return {};
		},
	});
	const context = Object.assign(new EventEmitter(), {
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
		{ markUsed: touch },
		() => {},
		changed,
	);
	await commands.restore();
	changed.mockClear();
	async function run(call: WireRequest, timeout?: number) {
		const plan = commands.plan(await commands.decode({ ...call, json: true }));
		if ("response" in plan) return plan.response;
		const invoke = "select" in plan ? plan.bind(plan.select()) : plan.run;
		const work = new Operation().start(
			undefined,
			timeout,
			(signal, executionDeadline) => invoke({ signal, executionDeadline }),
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
	return { run, driver, commands, events, touch, changed };
}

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
	const { run, driver, events, commands } = await fixture(true);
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
	const { driver, run, commands, events } = await fixture();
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
