import { expect, test } from "bun:test";
import type { BrowserContext, CDPSession, Page } from "playwright";
import { commandCall } from "../../apps/cli/src/cli/operands.ts";
import { BrowserOperations } from "../../packages/core/src/browser/operations.ts";
import { touchContact } from "../../packages/core/src/browser/touch.ts";
import { commandOperands } from "../../packages/core/src/commands/call.ts";
import {
	clickOptions,
	motionOptions,
	movePointer,
	wheelArgs,
} from "../../packages/core/src/commands/pointer.ts";

test("pointer CLI and IPC preserve signed and fractional arguments", () => {
	const move = commandCall(["mouse", "move", "-10.25", "0", "--steps", "8"]);
	expect(move).toEqual({
		command: "mouse move",
		input: { x: "-10.25", y: "0", steps: "8" },
	});
	expect(commandOperands(move)).toEqual({
		cmd: "mouse",
		args: ["move"],
		fields: { args: { x: "-10.25", y: "0" }, options: { steps: "8" } },
	});
	expect(
		commandOperands({ command: "mouse wheel", input: { dy: -30, dx: 0.5 } }),
	).toEqual({
		cmd: "mouse",
		args: ["wheel"],
		fields: { args: { dy: "-30", dx: "0.5" }, options: {} },
	});
});

test("invalid click modifiers and pointer operands fail validation", () => {
	expect(clickOptions.safeParse({ modifiers: "shift," }).success).toBe(false);
	expect(motionOptions.safeParse({ steps: "0" }).success).toBe(false);
	expect(() =>
		commandCall(["mouse", "move", "0", "1", "--duration", "2"]),
	).toThrow();
	expect(wheelArgs.safeParse({ dy: "NaN" }).success).toBe(false);
});

function pointerPage(
	context: BrowserContext,
	point: unknown,
	onMove?: () => void,
) {
	const moves: number[][] = [];
	class Mouse {
		async move(x: number, y: number, { steps = 1 } = {}) {
			moves.push([x, y, steps]);
			onMove?.();
		}
	}
	const page = {
		context: () => context,
		mainFrame: () => undefined,
		mouse: new Mouse(),
		_connection: {
			toImpl(target: object) {
				expect(target).toBe(page);
				return { mouse: { _currentPoint: () => point } };
			},
		},
	} as unknown as Page;
	return { page, moves };
}

test("each mouse step starts from the admitted page's driver position", async () => {
	const context = {} as BrowserContext;
	const runtime = new BrowserOperations(context);
	const { page, moves } = pointerPage(context, { x: -3.5, y: 1.25 });
	await runtime.run(page, {}, () =>
		movePointer(runtime.expose(page), { x: "11.5", y: "7.25" }, { steps: "3" }),
	);
	expect(moves).toEqual([
		[1.5, 3.25, 1],
		[6.5, 5.25, 1],
		[11.5, 7.25, 1],
	]);
});

test("cancellation during the first ordered mouse step prevents later sends", async () => {
	const context = {} as BrowserContext;
	const runtime = new BrowserOperations(context);
	const stop = new AbortController();
	const { page, moves } = pointerPage(context, { x: 0, y: 0 }, () =>
		stop.abort(new Error("interrupted")),
	);
	await expect(
		runtime.run(page, { signal: stop.signal }, () =>
			runtime.withOrderedInput(() =>
				movePointer(runtime.expose(page), { x: "60", y: "30" }, { steps: "3" }),
			),
		),
	).rejects.toThrow("interrupted");
	expect(moves).toEqual([[20, 10, 1]]);
});

test("only multi-step moves need a valid position from the same page", async () => {
	const context = {} as BrowserContext;
	const runtime = new BrowserOperations(context);
	const { page, moves } = pointerPage(context, { x: NaN, y: 0 });
	const peer = pointerPage(context, { x: 0, y: 0 });
	const move = (target: Page, steps?: string) =>
		runtime.run(page, {}, () =>
			movePointer(runtime.expose(target), { x: "6", y: "10" }, { steps }),
		);
	await move(page);
	await move(page, "1");
	await expect(move(page, "2")).rejects.toThrow();
	await expect(move(peer.page, "2")).rejects.toMatchObject({
		code: "BROWSER_OPERATION_SCOPE",
	});
	expect(moves).toEqual([
		[6, 10, 1],
		[6, 10, 1],
	]);
	expect(peer.moves).toEqual([]);
});

test("an interrupted touch sends only a cancellation before returning the page", async () => {
	const controller = new AbortController();
	const messages: string[] = [];
	const client = {
		send: async (_method: string, { type }: { type: string }) => {
			messages.push(type);
			if (type === "touchMove") controller.abort(new Error("stop"));
		},
	} as unknown as CDPSession;
	const contact = {
		start: { x: 1, y: 1 },
		move: { end: { x: 8, y: 8 }, steps: 4 },
	};
	await expect(
		touchContact(client, contact, controller.signal),
	).rejects.toThrow("stop");
	await expect(
		touchContact(client, contact, controller.signal),
	).rejects.toThrow("stop");
	expect(messages).toEqual(["touchStart", "touchMove", "touchCancel"]);
});

test("a failed touch and failed cancellation are both visible", async () => {
	const client = {
		send: async (_method: string, { type }: { type: string }) => {
			throw Error(type);
		},
	} as unknown as CDPSession;
	await expect(touchContact(client, { start: { x: 1, y: 2 } })).rejects.toThrow(
		/touchStart[\s\S]*touchCancel/,
	);
});
