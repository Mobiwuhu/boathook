import { beforeEach, describe, expect, test } from "bun:test";
import { RingBuffer } from "@boathook/plugin-sdk/utilities";
import {
	type ConsoleEntry,
	handleCDPConsoleEvent,
	handleCDPLogEvent,
} from "../packages/core/src/browser/cdp-console.ts";
import {
	formatConsoleEntries,
	handleConsole,
} from "../packages/core/src/commands/console.ts";
import { diagnosticsCommands } from "../packages/core/src/commands/definitions/diagnostics.ts";
import { prepareCli } from "./support/commands.ts";

function makeEntry(overrides: Partial<ConsoleEntry> = {}): ConsoleEntry {
	return {
		level: "log",
		text: "test message",
		location: {
			url: "https://example.com/app.js",
			lineNumber: 42,
			columnNumber: 10,
		},
		timestamp: Date.now(),
		...overrides,
	};
}

describe("console command", () => {
	let buffer: RingBuffer<ConsoleEntry>;

	beforeEach(() => {
		buffer = new RingBuffer<ConsoleEntry>(500);
	});

	test("reads formatted messages without consuming the buffer", () => {
		buffer.push(makeEntry({ level: "error", text: "Something broke" }));
		buffer.push(makeEntry({ level: "log", text: "User loaded" }));

		const res = handleConsole(buffer, {});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("[ERROR] Something broke");
			expect(res.data).toContain("[LOG] User loaded");
		}

		// Repeated reads still see the same entries.
		const res2 = handleConsole(buffer, {});
		expect(res2.ok).toBe(true);
		if (res2.ok) {
			expect(res2.data).toEqual(res.ok && res.data);
		}
	});

	test("filters by --level", () => {
		buffer.push(makeEntry({ level: "error", text: "Error msg" }));
		buffer.push(makeEntry({ level: "log", text: "Log msg" }));
		buffer.push(makeEntry({ level: "warning", text: "Warn msg" }));

		const res = handleConsole(buffer, { level: "error" });
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("[ERROR] Error msg");
			expect(res.data).not.toContain("[LOG]");
			expect(res.data).not.toContain("[WARNING]");
		}

		expect(buffer.peek()).toHaveLength(3);
	});

	test("--clear returns and empties the buffer", () => {
		buffer.push(makeEntry({ level: "log", text: "Persistent" }));

		const res1 = handleConsole(buffer, { clear: true });
		expect(res1.ok).toBe(true);
		if (res1.ok) {
			expect(res1.data).toContain("[LOG] Persistent");
		}

		// Clear returns the entries and empties the buffer.
		const res2 = handleConsole(buffer, {});
		expect(res2.ok).toBe(true);
		if (res2.ok) {
			expect(res2.data).toBe("No console messages.");
		}
	});

	test("validates message and exception filters before admission", () => {
		for (const args of [
			["--level", "fatal"],
			["--level"],
			["--level", "error", "--clear"],
			["--level", "error", "--exceptions"],
			["--exceptions", "--level", "error", "--clear"],
		]) {
			expect(prepareCli(diagnosticsCommands.console, "console", args).ok).toBe(
				false,
			);
		}
		expect(
			prepareCli(diagnosticsCommands.console, "console", [
				"--exceptions",
				"--clear",
			]).ok,
		).toBe(true);
	});

	test("empty buffer returns 'No console messages.'", () => {
		const res = handleConsole(buffer, {});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toBe("No console messages.");
		}
	});

	test("formats location on continuation line", () => {
		buffer.push(
			makeEntry({
				level: "error",
				text: "Uncaught TypeError",
				location: {
					url: "https://staging.example.com/static/js/app.js",
					lineNumber: 47,
					columnNumber: 12,
				},
			}),
		);

		const res = handleConsole(buffer, {});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data).toContain("[ERROR] Uncaught TypeError");
			expect(res.data).toContain(
				"        at https://staging.example.com/static/js/app.js:47:12",
			);
		}
	});

	test("returns JSON array when json option is true", () => {
		buffer.push(makeEntry({ level: "error", text: "Something broke" }));
		buffer.push(makeEntry({ level: "log", text: "User loaded" }));

		const res = handleConsole(buffer, { json: true });
		expect(res.ok).toBe(true);
		if (res.ok) {
			const parsed = res.data;
			expect(Array.isArray(parsed)).toBe(true);
			expect(parsed).toHaveLength(2);
			expect(parsed[0].level).toBe("error");
			expect(parsed[0].text).toBe("Something broke");
			expect(parsed[1].level).toBe("log");
		}
	});

	test("returns empty JSON array when no messages and json is true", () => {
		const res = handleConsole(buffer, { json: true });
		expect(res.ok).toBe(true);
		if (res.ok) {
			const parsed = res.data;
			expect(parsed).toEqual([]);
		}
	});

	test("JSON output respects --level filter", () => {
		buffer.push(makeEntry({ level: "error", text: "Error msg" }));
		buffer.push(makeEntry({ level: "log", text: "Log msg" }));

		const res = handleConsole(buffer, { level: "error", json: true });
		expect(res.ok).toBe(true);
		if (res.ok) {
			const parsed = res.data;
			expect(parsed).toHaveLength(1);
			expect(parsed[0].level).toBe("error");
		}
	});
});

describe("formatConsoleEntries", () => {
	test("uppercases level", () => {
		const formatted = formatConsoleEntries([
			makeEntry({ level: "warning", text: "test" }),
		]);
		expect(formatted).toContain("[WARNING]");
	});

	test("multiple entries separated by blank lines", () => {
		const entries = [
			makeEntry({ level: "log", text: "first" }),
			makeEntry({ level: "error", text: "second" }),
		];
		const formatted = formatConsoleEntries(entries);
		expect(formatted).toContain("\n\n");
	});
});

describe("CDP console capture", () => {
	let buffer: RingBuffer<ConsoleEntry>;

	beforeEach(() => {
		buffer = new RingBuffer<ConsoleEntry>(500);
	});

	describe("handleCDPConsoleEvent", () => {
		test("captures console.log with string argument", () => {
			handleCDPConsoleEvent(
				{
					type: "log",
					args: [{ type: "string", value: "Hello world" }],
					stackTrace: {
						callFrames: [
							{
								url: "https://example.com/app.js",
								lineNumber: 10,
								columnNumber: 5,
							},
						],
					},
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries).toHaveLength(1);
			expect(entries[0].level).toBe("log");
			expect(entries[0].text).toBe("Hello world");
			expect(entries[0].location.url).toBe("https://example.com/app.js");
			expect(entries[0].location.lineNumber).toBe(10);
			expect(entries[0].location.columnNumber).toBe(5);
		});

		test("captures console.warn", () => {
			handleCDPConsoleEvent(
				{
					type: "warning",
					args: [{ type: "string", value: "Warning message" }],
					stackTrace: { callFrames: [] },
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries).toHaveLength(1);
			expect(entries[0].level).toBe("warning");
			expect(entries[0].text).toBe("Warning message");
		});

		test("captures console.error", () => {
			handleCDPConsoleEvent(
				{
					type: "error",
					args: [{ type: "string", value: "Error message" }],
					stackTrace: { callFrames: [] },
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries).toHaveLength(1);
			expect(entries[0].level).toBe("error");
			expect(entries[0].text).toBe("Error message");
		});

		test("joins multiple arguments with spaces", () => {
			handleCDPConsoleEvent(
				{
					type: "log",
					args: [
						{ type: "string", value: "count:" },
						{ type: "number", value: 42, description: "42" },
					],
					stackTrace: { callFrames: [] },
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries[0].text).toBe("count: 42");
		});

		test("uses description for object arguments", () => {
			handleCDPConsoleEvent(
				{
					type: "log",
					args: [
						{
							type: "object",
							description: "Object",
							className: "Object",
						},
					],
					stackTrace: { callFrames: [] },
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries[0].text).toBe("Object");
		});

		test("handles missing stackTrace gracefully", () => {
			handleCDPConsoleEvent(
				{
					type: "log",
					args: [{ type: "string", value: "no stack" }],
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries).toHaveLength(1);
			expect(entries[0].text).toBe("no stack");
			expect(entries[0].location.url).toBe("");
			expect(entries[0].location.lineNumber).toBe(0);
		});

		test("handles empty args array", () => {
			handleCDPConsoleEvent(
				{
					type: "log",
					args: [],
					stackTrace: { callFrames: [] },
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries).toHaveLength(1);
			expect(entries[0].text).toBe("");
		});

		test("uses value for boolean and undefined args", () => {
			handleCDPConsoleEvent(
				{
					type: "log",
					args: [{ type: "boolean", value: true }, { type: "undefined" }],
					stackTrace: { callFrames: [] },
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries[0].text).toBe("true undefined");
		});

		test("prefers value over description for primitives", () => {
			handleCDPConsoleEvent(
				{
					type: "log",
					args: [{ type: "number", value: 3.14, description: "3.14" }],
					stackTrace: { callFrames: [] },
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries[0].text).toBe("3.14");
		});
	});

	describe("handleCDPLogEvent", () => {
		test("captures resource errors", () => {
			handleCDPLogEvent(
				{
					entry: {
						level: "error",
						text: "Failed to load resource: 404",
						source: "network",
						url: "https://example.com/missing.js",
						lineNumber: 0,
					},
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries).toHaveLength(1);
			expect(entries[0].level).toBe("error");
			expect(entries[0].text).toBe("Failed to load resource: 404");
			expect(entries[0].location.url).toBe("https://example.com/missing.js");
		});

		test("ignores worker source entries", () => {
			handleCDPLogEvent(
				{
					entry: {
						level: "error",
						text: "Worker error",
						source: "worker",
						url: "",
						lineNumber: 0,
					},
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries).toHaveLength(0);
		});

		test("handles missing url and lineNumber", () => {
			handleCDPLogEvent(
				{
					entry: {
						level: "warning",
						text: "Deprecation warning",
						source: "deprecation",
					},
				},
				buffer,
			);

			const entries = buffer.peek();
			expect(entries).toHaveLength(1);
			expect(entries[0].location.url).toBe("");
			expect(entries[0].location.lineNumber).toBe(0);
		});
	});
});
