import { describe, expect, test } from "bun:test";
import { unknownFlagsError } from "../packages/core/src/commands/flags.ts";

describe("unknownFlagsError", () => {
	test("formats single unknown flag", () => {
		const msg = unknownFlagsError("goto", ["--device"]);
		expect(msg).toBe(
			"Unknown flag for 'goto': --device. Run 'boathook help goto' for usage.",
		);
	});

	test("formats multiple unknown flags", () => {
		const msg = unknownFlagsError("screenshot", ["--device", "--foo"]);
		expect(msg).toBe(
			"Unknown flags for 'screenshot': --device, --foo. Run 'boathook help screenshot' for usage.",
		);
	});
});
