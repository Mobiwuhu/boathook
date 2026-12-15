import { expect, test } from "bun:test";
import type { CDPSession } from "playwright";
import { touchContact } from "../../packages/core/src/browser/touch.ts";
import {
	commandCall,
	commandOperands,
} from "../../packages/core/src/commands/call.ts";
import {
	clickOptions,
	motionOptions,
	wheelArgs,
} from "../../packages/core/src/commands/pointer.ts";

test("pointer CLI and Flow preserve signed and fractional arguments", () => {
	const move = commandCall([
		"mouse",
		"move",
		"-10.25",
		"0",
		"--steps",
		"8",
		"--duration",
		"120",
	]);
	expect(move).toEqual({
		command: "mouse move",
		input: { x: "-10.25", y: "0", steps: "8", duration: "120" },
	});
	expect(commandOperands(move)).toEqual({
		cmd: "mouse",
		args: ["move", "--steps", "8", "--duration", "120", "--", "-10.25", "0"],
	});
	expect(
		commandOperands({ command: "mouse wheel", input: { dy: -30, dx: 0.5 } }),
	).toEqual({
		cmd: "mouse",
		args: ["wheel", "--", "-30", "0.5"],
	});
});

test("invalid click modifiers and timed pointer operands fail validation", () => {
	expect(clickOptions.safeParse({ modifiers: "shift," }).success).toBe(false);
	expect(motionOptions.safeParse({ steps: "0" }).success).toBe(false);
	expect(motionOptions.safeParse({ duration: "-2" }).success).toBe(false);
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
