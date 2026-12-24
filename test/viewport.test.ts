import { expect, test } from "bun:test";
import { pluginError } from "@boathook/plugin-sdk";
import { devices } from "playwright";
import { desktop } from "../packages/core/src/browser/display.ts";
import { BrowserEnvironment } from "../packages/core/src/browser/environment.ts";
import type { PageInvocation } from "../packages/core/src/commands/definitions/definition.ts";
import { pageCommands } from "../packages/core/src/commands/definitions/page.ts";
import {
	describeDevice,
	listDevices,
} from "../packages/core/src/commands/devices.ts";
import { resolveViewport } from "../packages/core/src/commands/viewport.ts";
import { prepareCli } from "./support/commands.ts";
import { displayFixture } from "./support/display.ts";

async function setup(session = new BrowserEnvironment(), managed = true) {
	const fixture = displayFixture();
	const { page, client } = fixture;
	await session.attach(page, client, managed);
	fixture.send.mockClear();
	const environment = session.forPage(page);
	async function run(argv: string[], json = false) {
		const action = prepareCli(
			pageCommands.viewport.actions[argv.length ? "set" : "get"],
			"viewport",
			argv,
		);
		if (!action.ok) return action;
		try {
			return await action.run({
				environment,
				request: { json },
			} as PageInvocation);
		} catch (error) {
			return pluginError(error);
		}
	}
	return { ...fixture, environment, session, run };
}

test("scratch pages retain the session user agent while the driver owns their viewport", async () => {
	const session = new BrowserEnvironment({
		userAgent: "Test desktop",
		navigatorPlatform: "MacIntel",
		chromeMajor: "159",
		chromeFullVersion: "159.0.8154.112",
		platformVersion: "15.0",
		architecture: "arm",
		bitness: "64",
	});
	for (const managed of [false, true]) {
		const { page, client, actual, send } = displayFixture();
		await session.attach(page, client, managed);
		expect(actual.userAgent).toBe("Test desktop");
		const methods = send.mock.calls.map(([method]) => method);
		expect(methods.includes("Emulation.setDeviceMetricsOverride")).toBe(
			managed,
		);
	}
});

test("viewport changes and navigation reserve only the selected tab", () => {
	const { get, set } = pageCommands.viewport.actions;
	const read = prepareCli(get, "viewport", []);
	expect(read).toMatchObject({ ok: true, inspection: true });
	expect(read.ok && read.exclusive).not.toBe(true);
	for (const plan of [
		prepareCli(set, "viewport", ["320x568"]),
		prepareCli(pageCommands.goto, "goto", [
			"https://example.org",
			"--viewport",
			"320x568",
		]),
	]) {
		expect(plan.ok).toBe(true);
		expect(plan.ok && plan.exclusive).not.toBe(true);
	}
});

test.each([
	0, 1, 2,
])("a missing display reply at step %i cannot retain the queue or continue after recovery", async (step) => {
	const { session, page, send, environment } = await setup();
	const entered = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<Record<string, never>>();
	for (let i = 0; i < step; i++) send.mockResolvedValueOnce({});
	send.mockImplementationOnce(() => {
		entered.resolve();
		return reply.promise;
	});
	const controller = new AbortController();
	const writing = session
		.forPage(page, controller.signal)
		.setDisplay(desktop({ width: 1920, height: 1200 }));
	await entered.promise;
	controller.abort(new Error("expired"));
	await expect(writing).rejects.toThrow("expired");
	await environment.setDisplay(desktop({ width: 1024, height: 768 }));
	const count = send.mock.calls.length;
	reply.resolve({});
	await Bun.sleep(0);
	expect(send).toHaveBeenCalledTimes(count);
	expect((await setup(session)).actual.width).toBe(1024);
}, 2500);

test("a cancelled settings waiter neither dispatches later nor releases the current owner", async () => {
	const first = await setup();
	const second = await setup(first.session);
	const entered = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<typeof first.actual>();
	first.methods.evaluate.mockImplementationOnce(() => {
		entered.resolve();
		return reply.promise;
	});
	const writing = first.environment.setDisplay(
		desktop({ width: 900, height: 600 }),
	);
	await entered.promise;
	const controller = new AbortController();
	const queued = first.session
		.forPage(second.page, controller.signal)
		.setDisplay(desktop());
	controller.abort(new Error("expired"));
	await expect(queued).rejects.toThrow("expired");
	const next = second.environment.setDisplay(
		desktop({ width: 800, height: 600 }),
	);
	await Bun.sleep(0);
	expect(second.send).not.toHaveBeenCalled();
	reply.resolve(first.actual);
	await Promise.all([writing, next]);
	expect(second.send).toHaveBeenCalledTimes(3);
	expect((await setup(first.session)).actual.width).toBe(800);
});

test("an unresponsive rollback cannot block a second page or commit stale defaults", async () => {
	const { session, page, methods } = await setup();
	const other = await setup(session);
	const controller = new AbortController();
	const pending = Promise.withResolvers<typeof other.actual>();
	methods.evaluate
		.mockImplementationOnce(() => {
			controller.abort(new Error("cancelled"));
			return pending.promise;
		})
		.mockImplementationOnce(() => pending.promise);
	const change = session
		.forPage(page, controller.signal)
		.setDisplay(desktop({ width: 1920, height: 1200 }));
	await expect(change).rejects.toMatchObject({
		code: "DISPLAY_ROLLBACK_FAILED",
	});
	expect((await other.environment.inspect()).defaults.width).toBe(1440);
	await other.environment.setDisplay(desktop({ width: 800, height: 600 }));
	pending.reject(new Error("late"));
	expect((await setup(session)).actual.width).toBe(800);
}, 3000);

test("viewport shows actual geometry independently of the driver and new tabs", async () => {
	const { run, methods, actual } = await setup();
	expect(await run([])).toMatchObject({
		ok: true,
		data: expect.stringContaining("1440x900 @1x"),
	});
	methods.viewportSize.mockReturnValue(null);
	actual.width = 900;
	expect(await run([], true)).toMatchObject({
		ok: true,
		data: {
			driver: null,
			actual: { width: 900 },
			defaults: { width: 1440 },
			applied: { width: 1440 },
			differences: ["width"],
		},
	});
	expect(await run([])).toMatchObject({
		data: expect.stringContaining("Changed: width"),
	});
});

test.each([
	[["320", "568"], 320, 568, 1],
	[["320x568"], 320, 568, 1],
	[["768X1024"], 768, 1024, 1],
	[["--device", "iPhone SE"], 320, 568, 2],
	[["--preset", "mobile"], 375, 667, 1],
	[["--preset", "tablet"], 768, 1024, 1],
	[["--preset", "desktop"], 1440, 900, 1],
	[["640", "480", "1.25"], 640, 480, 1.25],
] as [
	string[],
	number,
	number,
	number,
][])("applies %j and reads back the measured dimensions", async (args, width, height, dpr) => {
	const { run, actual, environment } = await setup();
	expect(await run(args)).toMatchObject({
		ok: true,
		data: expect.stringContaining(`Viewport set to ${width}x${height}`),
	});
	expect(actual).toMatchObject({ width, height, dpr });
	expect(await environment.inspect()).toMatchObject({
		defaults: { width, height, dpr },
		differences: [],
	});
});

test.each(
	[
		["--device", "Nokia 3310"],
		["--device"],
		["--preset", "watch"],
		["--preset"],
		["--preset", "constructor"],
		["abc", "568"],
		["0", "568"],
		["320", "-1"],
		["320"],
		["320", "568", "0"],
		["320", "568", "Infinity"],
		["0x10", "480"],
		["555", "480", "0xff"],
		["480e2", "600"],
		["1", "10000001"],
		["320", "568", "2", "3"],
		["--device", "iPhone SE", "--preset", "mobile"],
		["--device", "iPhone SE", "--device", "iPhone SE"],
		["320x568", "--preset", "tablet"],
		["320x568", "2"],
	].map((args) => ({ args })),
)("rejects invalid size or preset %j before applying any changes", async ({
	args,
}) => {
	const { run, send } = await setup();
	expect(await run(args)).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
	});
	expect(send).not.toHaveBeenCalled();
});

test("list, search, info and display selection share every installed descriptor", async () => {
	const all = listDevices("", true);
	expect(all.ok).toBe(true);
	if (!all.ok || !Array.isArray(all.data)) throw new Error("missing catalog");
	expect(all.data).toHaveLength(Object.keys(devices).length);
	for (const [name, device] of Object.entries(devices)) {
		const selected = resolveViewport({ device: name });
		const screen =
			(device as typeof device & { screen?: typeof device.viewport }).screen ??
			device.viewport;
		expect(selected).toEqual({
			...(device.isMobile ? screen : device.viewport),
			screen,
			name,
			touchPoints: device.hasTouch ? 5 : 0,
			mobile: device.isMobile,
			dpr: device.deviceScaleFactor,
			userAgent: device.userAgent,
		});
		expect(all.data).toContainEqual(selected);
		expect(describeDevice(name.toLowerCase(), true)).toMatchObject({
			ok: true,
			data: selected,
		});
	}
	expect(listDevices("IPHONE 14", true)).toMatchObject({
		ok: true,
		data: all.data.filter((d) => d.name.includes("iPhone 14")),
	});
});

test("new pages are prepared in order, scratch and existing pages keep their display", async () => {
	const a = await setup();
	const b = await setup(a.session);
	const [, c] = await Promise.all([
		b.run(["--device", "iPhone 14"]),
		setup(a.session),
	]);
	const scratch = await setup(a.session, false);
	const phone = {
		width: 390,
		height: 844,
		dpr: 3,
		touchPoints: 5,
		userAgent: devices["iPhone 14"]?.userAgent,
	};
	expect(b.actual).toMatchObject(phone);
	expect(c.actual).toMatchObject(phone);
	expect(scratch.actual.width).toBe(1440);
	expect(a.actual.width).toBe(1440);
	await b.run(["640", "480", "2"]);
	expect(b.actual).toMatchObject({
		width: 640,
		height: 480,
		dpr: 2,
		touchPoints: 0,
		userAgent: "Desktop",
	});
	expect((await c.environment.inspect()).defaults).toMatchObject({
		width: 640,
		height: 480,
		dpr: 2,
		mobile: false,
	});
	expect(c.actual).toMatchObject(phone);
});

test("partial emulation failure and cancellation restore the previous settings", async () => {
	const { session, run, send, actual, methods, page } = await setup();
	const previous = structuredClone(actual);
	send
		.mockResolvedValueOnce({})
		.mockRejectedValueOnce(new Error("touch failed"));
	expect(await run(["--device", "iPhone 14"])).toMatchObject({
		ok: false,
		error: expect.stringContaining("touch failed"),
	});
	expect(actual).toEqual(previous);
	const controller = new AbortController();
	methods.evaluate.mockImplementationOnce(async () => {
		controller.abort(new Error("stop"));
		return actual;
	});
	await expect(
		session
			.forPage(page, controller.signal)
			.setDisplay(desktop({ width: 800, height: 600 })),
	).rejects.toThrow("stop");
	expect(actual).toEqual(previous);
	expect((await setup(session)).actual).toEqual(previous);
});

test("mismatched measurements and failed rollbacks are observable and never committed", async () => {
	const { methods, session, environment, actual } = await setup();
	methods.evaluate
		.mockResolvedValueOnce({ ...actual, dpr: 2 })
		.mockResolvedValueOnce({ ...actual, width: 1 });
	await expect(
		environment.setDisplay(desktop({ width: 500, height: 500 })),
	).rejects.toMatchObject({
		code: "DISPLAY_ROLLBACK_FAILED",
		message: expect.stringContaining("width"),
	});
	expect((await setup(session)).actual.width).toBe(1440);
});
