import { expect, test } from "bun:test";
import type { CDPSession } from "playwright";
import { commandCall } from "../../apps/cli/src/cli/operands.ts";
import { touchContact } from "../../packages/core/src/browser/touch.ts";
import { commandOperands } from "../../packages/core/src/commands/call.ts";
import {
	clickOptions,
	motionOptions,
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
