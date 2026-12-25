import { describe, expect, test } from "bun:test";
import {
	jsonForInvalidGlobalArgs,
	parseArgs,
} from "../apps/cli/src/cli/parse.ts";

describe("parseArgs", () => {
	test("accepts session names up to 64 ASCII characters", () => {
		const name = "Qa_1.0-".padEnd(64, "a");
		expect(parseArgs(["--session", name, "title"]).session).toBe(name);
	});

	test("preserves the name constraint in validation errors", () => {
		expect(() => parseArgs(["--session", "a".repeat(65), "title"])).toThrow(
			/--session.*64/,
		);
	});

	test("only the leading flags control the output and the selected session", () => {
		const tail = [
			"--filename",
			"test.ts",
			"--",
			"--session",
			"other",
			"--json",
		];
		expect(
			parseArgs([
				"--session=qa",
				"--json",
				"--json=false",
				"run-code",
				...tail,
			]),
		).toMatchObject({
			cmd: "run-code",
			args: tail,
			session: "qa",
			json: false,
		});
		expect(() =>
			parseArgs(["--snapshot-id=s1", "--snapshotId=s2", "title"]),
		).toThrow("repeated");
	});

	test("preserves a tab name for the daemon to resolve", () => {
		expect(
			parseArgs(["--session", "qa", "--tab", "codem", "title"]),
		).toMatchObject({
			session: "qa",
			tab: "codem",
			cmd: "title",
		});
	});

	test.each([
		"q".repeat(65),
		"qa/team",
		"qa:ai",
		".hidden",
		"中文",
	])("rejects an invalid session name in global options: %s", (name) => {
		expect(() => parseArgs(["--session", name, "title"])).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENTS", exitCode: 2 }),
		);
	});

	test("parses goto command with URL", () => {
		const result = parseArgs(["goto", "https://example.com"]);
		expect(result).toEqual({
			cmd: "goto",
			args: ["https://example.com"],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("does not rewrite an operand into a navigation command", () => {
		const result = parseArgs(["--timeout", "60000", "https://example.com"]);
		expect(result).toEqual({
			cmd: "https://example.com",
			args: [],
			timeout: 60000,
			session: undefined,
			json: false,
		});
	});

	test("parses text command with no args", () => {
		const result = parseArgs(["text"]);
		expect(result).toEqual({
			cmd: "text",
			args: [],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("parses the stop command with a session name", () => {
		const result = parseArgs(["session", "stop", "qa"]);
		expect(result).toEqual({
			cmd: "session",
			args: ["stop", "qa"],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("returns help command for empty args", () => {
		const result = parseArgs([]);
		expect(result).toEqual({
			cmd: "help",
			args: [],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("passes through unknown commands (server validates)", () => {
		const result = parseArgs(["unknown"]);
		expect(result).toEqual({
			cmd: "unknown",
			args: [],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("parses help with no args", () => {
		const result = parseArgs(["help"]);
		expect(result).toEqual({
			cmd: "help",
			args: [],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("parses help with command arg", () => {
		const result = parseArgs(["help", "goto"]);
		expect(result).toEqual({
			cmd: "help",
			args: ["goto"],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("parses --help flag", () => {
		const result = parseArgs(["--help"]);
		expect(result).toEqual({
			cmd: "--help",
			args: [],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("parses -h flag", () => {
		const result = parseArgs(["-h"]);
		expect(result).toEqual({
			cmd: "-h",
			args: [],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("parses command with --help flag (interception is in runCli)", () => {
		const result = parseArgs(["goto", "--help"]);
		expect(result).toEqual({
			cmd: "goto",
			args: ["--help"],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("extracts --timeout before the command", () => {
		const result = parseArgs([
			"--timeout",
			"60000",
			"goto",
			"https://example.com",
		]);
		expect(result).toEqual({
			cmd: "goto",
			args: ["https://example.com"],
			timeout: 60000,
			session: undefined,
			json: false,
		});
	});

	test.each([
		"abc",
		"25bad",
		"-5",
		"0",
		"1.5",
		"2147483648",
	])("rejects invalid timeout %s", (timeout) => {
		expect(() =>
			parseArgs(["--timeout", timeout, "goto", "https://example.com"]),
		).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENTS" }));
	});

	test.each([
		"--timeout",
		"--session",
		"--draft",
	])("rejects a missing value for %s", (flag) => {
		expect(() => parseArgs([flag])).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENTS" }),
		);
	});

	test("preserves a command's own --timeout", () => {
		const result = parseArgs([
			"plugin",
			"report",
			"export",
			"--timeout",
			"10000",
		]);
		expect(result).toEqual({
			cmd: "plugin",
			args: ["report", "export", "--timeout", "10000"],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("preserves multiple non-timeout args", () => {
		const result = parseArgs(["fill", "input.email", "user@test.com"]);
		expect(result).toEqual({
			cmd: "fill",
			args: ["input.email", "user@test.com"],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("extracts --session before the command", () => {
		const result = parseArgs([
			"--session",
			"worker-1",
			"goto",
			"https://example.com",
		]);
		expect(result).toEqual({
			cmd: "goto",
			args: ["https://example.com"],
			timeout: undefined,
			session: "worker-1",
			json: false,
		});
	});

	test("keeps draft targeting separate from the template used for session creation", () => {
		expect(
			parseArgs(["--draft=qa", "--tab=t2", "snapshot", "-i"]),
		).toMatchObject({
			draft: "qa",
			tab: "t2",
			cmd: "snapshot",
			args: ["-i"],
		});
		const start = parseArgs(["session", "start", "qa", "--template", "qa"]);
		expect(start.draft).toBeUndefined();
		expect(start.args).toEqual(["start", "qa", "--template", "qa"]);
	});

	test("rejects selecting both a session and its namesake template", () => {
		expect(() =>
			parseArgs(["--session", "qa", "--draft", "qa", "url"]),
		).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENTS", exitCode: 2 }),
		);
	});

	test("extracts --json before the command", () => {
		const result = parseArgs(["--json", "snapshot"]);
		expect(result).toEqual({
			cmd: "snapshot",
			args: [],
			timeout: undefined,
			session: undefined,
			json: true,
		});
	});

	test("combines --session, --timeout, and --json", () => {
		const result = parseArgs([
			"--session",
			"s1",
			"--timeout",
			"5000",
			"--json",
			"url",
		]);
		expect(result).toEqual({
			cmd: "url",
			args: [],
			timeout: 5000,
			session: "s1",
			json: true,
		});
	});

	test("parses equals-form global flags for page commands", () => {
		expect(
			parseArgs([
				"--session=qa",
				"--tab=t1",
				"--snapshot-id=s1",
				"--json",
				"click",
				"@e1",
			]),
		).toMatchObject({
			cmd: "click",
			args: ["@e1"],
			session: "qa",
			tab: "t1",
			snapshotId: "s1",
			json: true,
		});
	});

	test("duplicate selectors cannot silently change the target", () => {
		for (const key of ["--session", "--tab", "--draft", "--snapshot-id"])
			expect(() => parseArgs([key, "first", `${key}=second`, "title"])).toThrow(
				"repeated",
			);
	});
	test("--timeout before command is parsed correctly", () => {
		const result = parseArgs(["--timeout", "5000", "title"]);
		expect(result).toEqual({
			cmd: "title",
			args: [],
			timeout: 5000,
			session: undefined,
			json: false,
		});
	});

	test("--session before command is parsed correctly", () => {
		const result = parseArgs(["--session", "mysession", "url"]);
		expect(result).toEqual({
			cmd: "url",
			args: [],
			timeout: undefined,
			session: "mysession",
			json: false,
		});
	});

	test("--json before command is parsed correctly", () => {
		const result = parseArgs(["--json", "session", "status", "qa"]);
		expect(result).toEqual({
			cmd: "session",
			args: ["status", "qa"],
			timeout: undefined,
			session: undefined,
			json: true,
		});
	});

	test("all global flags before command", () => {
		const result = parseArgs([
			"--timeout",
			"5000",
			"--session",
			"s1",
			"--json",
			"goto",
			"https://example.com",
		]);
		expect(result).toEqual({
			cmd: "goto",
			args: ["https://example.com"],
			timeout: 5000,
			session: "s1",
			json: true,
		});
	});

	test("the plugin owns --format after its command", () => {
		const result = parseArgs([
			"--timeout",
			"3000",
			"--session",
			"plugin",
			"--json",
			"plugin",
			"report",
			"export",
			"--format",
			"xml",
		]);
		expect(result).toEqual({
			cmd: "plugin",
			args: ["report", "export", "--format", "xml"],
			timeout: 3000,
			session: "plugin",
			json: true,
		});
	});

	test("honors explicit text output and negated booleans", () => {
		expect(parseArgs(["--format=text", "help"]).cmd).toBe("--format=text");
		expect(parseArgs(["--json", "--no-json", "help"]).json).toBe(false);
		expect(parseArgs(["--json=true", "--help"]).json).toBe(true);
	});

	test("only uses leading output flags for errors in global options", () => {
		expect(
			jsonForInvalidGlobalArgs([
				"--timeout",
				"bad",
				"plugin",
				"report",
				"export",
				"--format",
				"json",
			]),
		).toBe(false);
		expect(jsonForInvalidGlobalArgs(["--json", "--timeout"])).toBe(true);
		expect(
			jsonForInvalidGlobalArgs(["--json", "--format=text", "--session"]),
		).toBe(true);
		expect(jsonForInvalidGlobalArgs(["--session", "--json", "--timeout"])).toBe(
			false,
		);
	});
});
