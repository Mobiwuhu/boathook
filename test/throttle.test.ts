import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "playwright";
import { BrowserEnvironment } from "../packages/core/src/browser/environment.ts";
import type { PageInvocation } from "../packages/core/src/commands/definitions/definition.ts";
import { sessionCommands } from "../packages/core/src/commands/definitions/session.ts";
import { prepareCli } from "./support/commands.ts";

async function attach(
	session = new BrowserEnvironment(),
	send: () => Promise<void> = async () => {},
) {
	const writes: unknown[] = [];
	const page = { isClosed: () => false } as Page;
	const client = Object.assign(new EventEmitter(), {
		async send(method: string, params: unknown) {
			if (method === "Emulation.setFocusEmulationEnabled") return;
			expect(method).toBe("Network.emulateNetworkConditions");
			writes.push(params);
			await send();
		},
	});
	await session.attach(page, client as unknown as CDPSession);
	const environment = session.forPage(page);
	async function run(...args: string[]) {
		const action = prepareCli(sessionCommands.throttle, "throttle", args);
		if (!action.ok) throw new Error(action.error);
		const result = await action.run({
			environment,
			request: {},
		} as PageInvocation);
		if (!result.ok) throw new Error(result.error);
		return result.data;
	}
	return { session, page, environment, client, writes, run };
}

test.each([
	["slow-3g", 50, 25, 2000],
	["3g", 187, 75, 400],
	["4g", 1500, 750, 60],
	["wifi", 3750, 1500, 20],
	["cable", 6250, 3125, 5],
] as const)("applies and inspects %s on one connection", async (name, down, up, latency) => {
	const { run, writes } = await attach();
	expect(await run("status")).toBe("Throttle: off");
	const applied = await run(name);
	expect(applied).toContain(name);
	expect(await run("status")).toBe(applied);
	expect(writes).toEqual([
		{
			offline: false,
			downloadThroughput: down * 1024,
			uploadThroughput: up * 1024,
			latency,
		},
	]);
	expect(await run("off")).toBe("Throttle: disabled");
	expect(writes[1]).toEqual({
		offline: false,
		downloadThroughput: -1,
		uploadThroughput: -1,
		latency: 0,
	});
});

test("invalid or conflicting settings cannot mutate Chrome", async () => {
	const { run, writes } = await attach();
	for (const args of [
		[],
		["lte"],
		["constructor"],
		["status", "extra"],
		["4g", "--latency", "100"],
		["--upload", "0"],
		["--upload", "-2"],
		["--download"],
		["--latency", "12ms"],
		["--latency", "1", "--latency", "2"],
	])
		await expect(run(...args)).rejects.toThrow();
	expect(writes).toHaveLength(0);
});

test("custom rates support independent flags, no leakage between pages", async () => {
	const first = await attach();
	const other = await attach(first.session);
	expect(await first.run("--latency", "800")).toContain("custom");
	expect(first.writes[0]).toEqual({
		offline: false,
		latency: 800,
		downloadThroughput: 500 * 1024,
		uploadThroughput: 100 * 1024,
	});
	expect(await other.run("status")).toBe("Throttle: off");
	await first.session.setOffline(true);
	await first.run("--download", "200", "--upload", "50", "--latency", "100");
	expect(first.writes.at(-1)).toEqual({
		offline: true,
		downloadThroughput: 200 * 1024,
		uploadThroughput: 50 * 1024,
		latency: 100,
	});
	expect(await first.run("status")).toContain("session offline");
	await first.session.setOffline(false);
	expect(first.writes.at(-1)).toEqual({
		offline: false,
		downloadThroughput: 200 * 1024,
		uploadThroughput: 50 * 1024,
		latency: 100,
	});
	expect(other.writes.at(-1)).toMatchObject({ offline: false, latency: 0 });
});

test("failed session change restores even the last attempted page and leaves new tabs online", async () => {
	const first = await attach();
	await first.run("wifi");
	let attempts = 0;
	const second = await attach(first.session, async () => {
		if (++attempts === 1) throw new Error("connection refused");
	});
	await expect(first.session.setOffline(true)).rejects.toThrow(
		"connection refused",
	);
	expect(first.writes.at(-1)).toMatchObject({ offline: false, latency: 20 });
	expect(second.writes.at(-1)).toMatchObject({ offline: false, latency: 0 });
	expect((await attach(first.session)).writes).toHaveLength(0);
});

test("a cancelled update rolls back and a popup waits for its final result", async () => {
	const cancel = new AbortController();
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const first = await attach(undefined, async () => {
		started.resolve();
		await gate.promise;
	});
	const writing = first.session.setOffline(true, cancel.signal);
	await started.promise;
	const popup = attach(first.session);
	cancel.abort(new Error("cancelled"));
	gate.resolve();
	await expect(writing).rejects.toThrow("cancelled");
	expect((await popup).writes).toHaveLength(0);
	expect(first.writes.at(-1)).toMatchObject({ offline: false });
});

test("a silent network target cannot retain the session or report a successful rollback", async () => {
	const entered = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const first = await attach();
	const second = await attach(first.session, () => {
		entered.resolve();
		return reply.promise;
	});
	const controller = new AbortController();
	const update = first.session.setOffline(true, controller.signal);
	await entered.promise;
	controller.abort();
	await expect(update).rejects.toMatchObject({
		code: "NETWORK_ROLLBACK_FAILED",
	});
	expect(first.environment.networkStatus().offline).toBe(false);
	expect(() => second.environment.networkStatus()).toThrow("Reapply");
	expect((await attach(first.session)).writes).toHaveLength(0);
	reply.resolve();
	await Bun.sleep(0);
	expect(() => second.environment.networkStatus()).toThrow("Reapply");
}, 3000);

test("unknown and disconnected connections cannot report cached success", async () => {
	let fail = true;
	const { run, session, page, client, writes } = await attach(
		undefined,
		async () => {
			if (fail) throw new Error("failed");
		},
	);
	await expect(run("3g")).rejects.toThrow("Could not restore");
	await expect(run("status")).rejects.toThrow("Reapply");
	fail = false;
	await run("wifi");
	client.emit("close");
	await expect(run("status")).rejects.toThrow("detached");
	session.release(page);
	await session.setOffline(true);
	expect(writes).toHaveLength(3);
	const next = await attach(session);
	expect(next.writes).toEqual([
		{ offline: true, downloadThroughput: -1, uploadThroughput: -1, latency: 0 },
	]);
});
