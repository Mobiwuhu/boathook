import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { BrowserContext, Page } from "playwright";
import { createSessionCommands } from "../packages/core/src/daemon/commands.ts";
import { CommandScheduler } from "../packages/core/src/daemon/scheduler.ts";
import { CommandSupervisor } from "../packages/core/src/daemon/supervisor.ts";
import type { WireRequest } from "../packages/core/src/ipc/protocol.ts";
import { documentFixture } from "./support/refs.ts";

// Exercise the actual planner and browser fences. Only the driver is simulated.
async function fixture(throttled = false) {
	const touch = mock(() => {});
	const events: string[] = [];
	const driver = { restore: false, input: false, read: async () => {} };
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
		locator: () => ({
			click: async () => {
				events.push("click");
				throw Error("click failed");
			},
			evaluateAll: async () => -1,
			ariaSnapshot: async () => {
				events.push("read");
				await driver.read();
				events.push("settled");
				return '- button "Save" [ref=e1]';
			},
		}),
		evaluateHandle: async () => documentFixture(),
		title: async () => {
			events.push("title");
			return "fixture";
		},
	}) as unknown as Page;
	const commands = createSessionCommands(
		{ page, context, config: null, sessionName: "test" },
		{ markUsed: touch },
		() => {},
	);
	await commands.restore();
	async function run(call: WireRequest) {
		const plan = commands.plan(await commands.decode({ ...call, json: true }));
		if ("response" in plan) return plan.response;
		const invoke = "select" in plan ? plan.bind(plan.select()) : plan.run;
		return invoke({ signal: new AbortController().signal });
	}
	if (throttled)
		await run({ command: "tab keep", input: { mode: "throttled" } });
	events.length = 0;
	return { run, driver, commands, events, touch };
}

test("invalid input cannot focus the page, mark usage or consume a snapshot ID", async () => {
	const { run, touch, events, commands } = await fixture();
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
		const attempt = run({ command: "keydown", input: { key: "Shift" } });
		if (fails)
			await expect(attempt).rejects.toThrow(/down failed[\s\S]*restore failed/);
		else
			expect(await attempt).toMatchObject({
				ok: false,
				code: "TAB_KEEP_ROLLBACK_FAILED",
				error: expect.stringContaining("Do not repeat"),
				report: { data: { action: { status: "completed" } } },
			});
		expect(events).toEqual(["focus", "down", "restore", "up"]);
		expect(await run({ command: "title" })).toMatchObject({ ok: true });
		await expect(
			run({ command: "keydown", input: { key: "Alt" } }),
		).rejects.toMatchObject({ code: "TAB_NOT_ACTIVE" });
	} finally {
		await commands.close();
	}
});

test("a Flow preserves a completed action and drains its timed-out driver read before the next step", async () => {
	const { driver, events, commands } = await fixture();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	driver.read = () => {
		started.resolve();
		return finish.promise;
	};
	const scheduler = new CommandScheduler(
		new CommandSupervisor().start,
		() => {},
	);
	const work = scheduler.enqueue({
		run: async (execute) => {
			await execute("flow run", async (execution) => {
				const runtime = commands.flowRuntime(
					{ cmd: "flow", args: ["run"], json: true },
					{ ...execution, inputOwner: Symbol() },
				);
				const result = await runtime.execute({
					command: "keydown",
					input: { key: "Shift" },
					timeout: 250,
					observe: true,
				});
				expect(result).toMatchObject({
					ok: true,
					data: {
						action: { status: "completed" },
						observation: { status: "timeout" },
					},
				});
				await runtime.execute({ command: "title" });
				return { ok: true, data: "done" };
			});
		},
	});
	try {
		await Promise.race([started.promise, work]);
		await Bun.sleep(320);
		expect(events).toContain("read");
		expect(events).not.toContain("title");
		finish.resolve();
		await work;
		expect(events.indexOf("settled")).toBeGreaterThan(-1);
		expect(events.indexOf("title")).toBeGreaterThan(events.indexOf("settled"));
	} finally {
		finish.resolve();
		await work.catch(() => {});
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
