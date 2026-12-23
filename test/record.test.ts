import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { commandOperands } from "../packages/core/src/commands/call.ts";
import { artifactsCommands } from "../packages/core/src/commands/definitions/artifacts.ts";
import { createRecordHandler } from "../packages/core/src/commands/record/handler.ts";
import {
	convertToFlowSteps,
	createRecorder,
	deduplicateSteps,
	getInjectedScript,
	recorderBindingName,
	replaceBaseUrl,
} from "../packages/core/src/commands/record/recorder.ts";
import { prepareCli } from "./support/commands.ts";

const recorder = createRecorder();
const record = createRecordHandler(recorder);
const {
	getRecorderNonce,
	getStepCount,
	isPaused,
	isRecording,
	parseRecordedEventPayload,
	pauseSession,
	pushEvent,
	resumeSession,
	startSession,
	stopSession,
} = recorder;

function handleRecord(page: Page, args: string[]) {
	const [action, ...operands] = args;
	const definition = artifactsCommands.record.actions[action ?? ""];
	if (!definition || !("prepare" in definition))
		throw new Error("Missing record leaf");
	const prepared = prepareCli(definition, `record ${action}`, operands);
	return prepared.ok
		? prepared.run({
				record,
				request: {},
				withContext: (run: (context: object) => unknown) => run({}),
				withPage: (run: any) =>
					run({
						page,
						activeTabState: { dialogs: { assertUnblocked: () => {} } },
						withPageLifetime: async (observe: () => unknown) => observe(),
					}),
			} as never)
		: prepared;
}

// --- recorder.ts unit tests ---

describe("recorded event boundary", () => {
	test("accepts one Flow locator, rejects missing, conflicting and stale descriptors", () => {
		const recorder = createRecorder();
		recorder.startSession("validation", "out.json");
		const parse = (event: object) =>
			recorder.parseRecordedEventPayload(
				JSON.stringify({
					nonce: recorder.getRecorderNonce(),
					event: { type: "click", timestamp: 1, ...event },
				}),
			);
		for (const target of [
			{},
			{ selector: "  " },
			{ name: "A", selector: "#b" },
			{ placeholder: "old" },
			{ name: "x".repeat(4097) },
		])
			expect(parse({ target })).toBeNull();
		expect(parse({ type: "fill", target: { selector: "#a" } })).toBeNull();
		expect(
			parse({ type: "navigation", url: "https://example.com/" }),
		).toBeNull();
		expect(
			parse({ type: "fill", target: { selector: "#a" }, value: "" }),
		).toMatchObject({ target: { selector: "#a" }, value: "" });
		recorder.stopSession();
	});
});

describe("deduplicateSteps", () => {
	test("collapses rapid fill events on same target", () => {
		const steps = [
			{
				event: {
					type: "fill" as const,
					target: { name: "Email" },
					value: "t",
					timestamp: 1000,
				},
			},
			{
				event: {
					type: "fill" as const,
					target: { name: "Email" },
					value: "te",
					timestamp: 1100,
				},
			},
			{
				event: {
					type: "fill" as const,
					target: { name: "Email" },
					value: "test",
					timestamp: 1200,
				},
			},
		];
		const result = deduplicateSteps(steps);
		expect(result).toHaveLength(1);
		expect(result[0].event.value).toBe("test");
	});

	test("does not collapse fills on different targets", () => {
		const steps = [
			{
				event: {
					type: "fill" as const,
					target: { name: "Email" },
					value: "a@b.com",
					timestamp: 1000,
				},
			},
			{
				event: {
					type: "fill" as const,
					target: { name: "Password" },
					value: "secret",
					timestamp: 1100,
				},
			},
		];
		const result = deduplicateSteps(steps);
		expect(result).toHaveLength(2);
	});

	test("does not collapse fills with large time gap", () => {
		const steps = [
			{
				event: {
					type: "fill" as const,
					target: { name: "Email" },
					value: "a",
					timestamp: 1000,
				},
			},
			{
				event: {
					type: "fill" as const,
					target: { name: "Email" },
					value: "ab",
					timestamp: 5000,
				},
			},
		];
		const result = deduplicateSteps(steps);
		expect(result).toHaveLength(2);
	});

	test("returns empty array for empty input", () => {
		expect(deduplicateSteps([])).toEqual([]);
	});
});

describe("convertToFlowSteps", () => {
	test("converts click events", () => {
		const steps = convertToFlowSteps([
			{
				event: {
					type: "click",
					target: { name: "Login" },
					timestamp: 1000,
				},
			},
		]);
		expect(steps).toEqual([{ command: "click", input: { name: "Login" } }]);
	});

	test("converts fill events", () => {
		const steps = convertToFlowSteps([
			{
				event: {
					type: "fill",
					target: { name: "Email" },
					value: "test@example.com",
					timestamp: 1000,
				},
			},
		]);
		expect(steps).toEqual([
			{ command: "fill", input: { name: "Email", value: "test@example.com" } },
		]);
	});

	test("converts select events", () => {
		const steps = convertToFlowSteps([
			{
				event: {
					type: "select",
					target: { name: "Country" },
					value: "US",
					timestamp: 1000,
				},
			},
		]);
		expect(steps).toEqual([
			{
				command: "select",
				input: { name: "Country", option: ["US"], by: "value" },
			},
		]);
	});

	test("converts navigation events", () => {
		const steps = convertToFlowSteps([
			{
				event: {
					type: "navigation",
					url: "https://example.com/login",
					timestamp: 1000,
				},
			},
		]);
		expect(steps).toEqual([
			{ command: "goto", input: { url: "https://example.com/login" } },
		]);
	});
});

describe("replaceBaseUrl", () => {
	test("replaces base URL with variable", () => {
		const steps = [
			{ command: "goto", input: { url: "https://example.com/login" } },
			{ command: "goto", input: { url: "https://example.com/dashboard" } },
		];
		const result = replaceBaseUrl(steps, "https://example.com");
		expect(result).toEqual([
			{ command: "goto", input: { url: "{{base_url}}/login" } },
			{ command: "goto", input: { url: "{{base_url}}/dashboard" } },
		]);
	});

	test("does not replace unrelated URLs", () => {
		const steps = [
			{ command: "goto", input: { url: "https://other.com/page" } },
		];
		const result = replaceBaseUrl(steps, "https://example.com");
		expect(result).toEqual([
			{ command: "goto", input: { url: "https://other.com/page" } },
		]);
	});

	test("strips trailing slash from base", () => {
		const steps = [
			{ command: "goto", input: { url: "https://example.com/page" } },
		];
		const result = replaceBaseUrl(steps, "https://example.com/");
		expect(result).toEqual([
			{ command: "goto", input: { url: "{{base_url}}/page" } },
		]);
	});

	test("does not modify non-goto steps", () => {
		const steps = [{ command: "click", input: { name: "Submit" } }];
		const result = replaceBaseUrl(steps, "https://example.com");
		expect(result).toEqual([{ command: "click", input: { name: "Submit" } }]);
	});
});

describe("getInjectedScript", () => {
	test("returns a non-empty script string", () => {
		const script = getInjectedScript();
		expect(typeof script).toBe("string");
		expect(script.length).toBeGreaterThan(0);
	});

	test("references __boathookRecordEvent", () => {
		const script = getInjectedScript();
		expect(script).toContain("__boathookRecordEvent");
	});

	test("embeds recorder nonce in forwarded events", () => {
		const script = getInjectedScript("test-nonce");
		expect(script).toContain('const nonce = "test-nonce"');
		expect(script).toContain("JSON.stringify({ nonce, event })");
	});

	test("includes click, input, and change listeners", () => {
		const script = getInjectedScript();
		expect(script).toContain("'click'");
		expect(script).toContain("'input'");
		expect(script).toContain("'change'");
	});
});

// --- Session state tests ---

describe("recording session state", () => {
	beforeEach(() => {
		// Ensure clean state — stop any active session
		if (isRecording()) {
			stopSession();
		}
	});

	test("starts and stops a session", () => {
		expect(isRecording()).toBe(false);
		startSession("test-flow", "out.json");
		expect(isRecording()).toBe(true);

		const result = stopSession();
		expect(isRecording()).toBe(false);
		expect(result.config.description).toBe("test-flow");
		expect(result.outputPath).toBe("out.json");
	});

	test("pauses and resumes", () => {
		startSession("test", "out.json");

		expect(isPaused()).toBe(false);
		pauseSession();
		expect(isPaused()).toBe(true);
		resumeSession();
		expect(isPaused()).toBe(false);

		stopSession();
	});

	test("does not capture events when paused", () => {
		startSession("test", "out.json");

		pushEvent({
			type: "click",
			target: { name: "A" },
			timestamp: 1000,
		});
		expect(getStepCount()).toBe(1);

		pauseSession();
		pushEvent({
			type: "click",
			target: { name: "B" },
			timestamp: 2000,
		});
		expect(getStepCount()).toBe(1);

		resumeSession();
		pushEvent({
			type: "click",
			target: { name: "C" },
			timestamp: 3000,
		});
		expect(getStepCount()).toBe(2);

		stopSession();
	});

	test("detects base URL from first navigation", () => {
		startSession("test", "out.json");

		pushEvent({
			type: "navigation",
			url: "https://myapp.com/login",
			timestamp: 1000,
		});
		pushEvent({
			type: "navigation",
			url: "https://myapp.com/dashboard",
			timestamp: 2000,
		});

		const result = stopSession();
		// Both should have {{base_url}} replacements
		expect(result.config.steps).toEqual([
			{ command: "goto", input: { url: "{{base_url}}/login" } },
			{ command: "goto", input: { url: "{{base_url}}/dashboard" } },
		]);
	});

	test("parses only events with the active recorder nonce", () => {
		startSession("test", "out.json");
		const nonce = getRecorderNonce();

		expect(
			parseRecordedEventPayload(
				JSON.stringify({
					nonce: "wrong",
					event: { type: "click", timestamp: 1000 },
				}),
			),
		).toBeNull();

		expect(
			parseRecordedEventPayload(
				JSON.stringify({
					nonce,
					event: {
						type: "click",
						target: { name: "Save", extra: "ignored" },
						timestamp: 1000,
					},
				}),
			),
		).toEqual({
			type: "click",
			target: { name: "Save" },
			timestamp: 1000,
		});

		stopSession();
	});

	test("rejects oversized recorder payloads", () => {
		startSession("test", "out.json");
		const nonce = getRecorderNonce();

		expect(
			parseRecordedEventPayload(
				JSON.stringify({
					nonce,
					event: {
						type: "fill",
						target: { selector: "#field" },
						value: "x".repeat(5000),
						timestamp: 1000,
					},
				}),
			),
		).toBeNull();

		stopSession();
	});
});

// --- handleRecord command tests ---

describe("handleRecord", () => {
	let directory: string;
	let startArgs: string[];

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "boathook-record-"));
		startArgs = ["start", "--out", join(directory, "recording.flow.json")];
	});

	afterEach(() => {
		if (isRecording()) stopSession();
		rmSync(directory, { recursive: true, force: true });
	});

	function createMockPage() {
		type AnyFn = (...args: unknown[]) => unknown;
		const exposedFunctions: Record<string, AnyFn> = {};
		const initScripts: string[] = [];
		const evaluatedScripts: string[] = [];
		const listeners: Record<string, AnyFn[]> = {};

		return {
			exposeFunction: mock(async (name: string, fn: AnyFn) => {
				exposedFunctions[name] = fn;
				return {
					dispose: async () => {
						delete exposedFunctions[name];
					},
				};
			}),
			addInitScript: mock(async (script: string) => {
				initScripts.push(script);
				return {
					dispose: async () => {
						initScripts.splice(initScripts.indexOf(script), 1);
					},
				};
			}),
			isClosed: () => false,
			frames: () => [],
			evaluate: mock(async (script: string) => {
				evaluatedScripts.push(script as string);
			}),
			mainFrame: mock(() => ({
				url: () => "https://example.com",
			})),
			on: mock((event: string, fn: AnyFn) => {
				if (!listeners[event]) listeners[event] = [];
				listeners[event].push(fn);
			}),
			off: mock((event: string, fn: AnyFn) => {
				listeners[event] =
					listeners[event]?.filter((listener) => listener !== fn) ?? [];
			}),
			_exposed: exposedFunctions,
			_initScripts: initScripts,
			_evaluated: evaluatedScripts,
			_listeners: listeners,
		};
	}

	test("stopping an empty recording reports failure and creates no Flow file", async () => {
		const page = createMockPage() as unknown as Page;
		expect((await handleRecord(page, startArgs)).ok).toBe(true);
		const result = await handleRecord(page, ["stop"]);
		expect(result).toMatchObject({
			ok: false,
			error: "No replayable steps were recorded.",
		});
		expect(existsSync(join(directory, "recording.flow.json"))).toBe(false);
	});

	test("saved click, fill and select reuse standard named Flow operands", async () => {
		const page = createMockPage() as unknown as Page;
		await handleRecord(page, startArgs);
		pushEvent({ type: "click", target: { selector: "#open" }, timestamp: 1 });
		pushEvent({
			type: "fill",
			target: { selector: "#field" },
			value: "",
			timestamp: 2,
		});
		pushEvent({
			type: "select",
			target: { selector: "#choice" },
			value: "a",
			timestamp: 3,
		});
		expect((await handleRecord(page, ["stop"])).ok).toBe(true);
		const { steps } = await Bun.file(
			join(directory, "recording.flow.json"),
		).json();
		expect(
			steps.map((step: Parameters<typeof commandOperands>[0]) =>
				commandOperands(step),
			),
		).toEqual([
			{
				cmd: "click",
				args: [],
				fields: { args: { selector: "#open" }, options: {} },
			},
			{
				cmd: "fill",
				args: [],
				fields: { args: { selector: "#field", value: "" }, options: {} },
			},
			{
				cmd: "select",
				args: [],
				fields: {
					args: { selector: "#choice", option: ["a"] },
					options: { by: "value" },
				},
			},
		]);
	});

	test("start exposes function and injects script", async () => {
		const page = createMockPage();

		// Ensure clean state
		if (isRecording()) stopSession();

		const result = await handleRecord(page as any, startArgs);
		expect(result.ok).toBe(true);
		expect(page.exposeFunction).toHaveBeenCalled();
		expect(page.addInitScript).toHaveBeenCalled();
		expect(page.evaluate).toHaveBeenCalled();

		// Clean up
		await handleRecord(page as any, ["stop"]);
	});

	test("exposed record callback ignores events without the active nonce", async () => {
		const page = createMockPage();

		if (isRecording()) stopSession();

		await handleRecord(page as any, startArgs);
		const callback = page._exposed[recorderBindingName(getRecorderNonce())];
		callback(
			JSON.stringify({
				type: "click",
				target: { name: "Forged" },
				timestamp: 1000,
			}),
		);
		expect(getStepCount()).toBe(0);

		callback(
			JSON.stringify({
				nonce: getRecorderNonce(),
				event: {
					type: "click",
					target: { name: "Real" },
					timestamp: 1000,
				},
			}),
		);
		expect(getStepCount()).toBe(1);

		await handleRecord(page as any, ["stop"]);
	});

	test("start with custom output and name", async () => {
		const page = createMockPage();

		if (isRecording()) stopSession();

		const result = await handleRecord(page as any, [
			"start",
			"--out",
			join(directory, "test.flow.json"),
			"--name",
			"my flow",
		]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("test.flow.json");
			expect(result.data).toContain("my flow");
		}

		// Clean up
		await handleRecord(page as any, ["stop"]);
	});

	test("start fails if already recording", async () => {
		const page = createMockPage();

		if (isRecording()) stopSession();

		await handleRecord(page as any, startArgs);
		const result = await handleRecord(page as any, startArgs);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("already in progress");
		}

		// Clean up
		await handleRecord(page as any, ["stop"]);
	});

	test("stop fails if not recording", async () => {
		const page = createMockPage();
		if (isRecording()) stopSession();

		const result = await handleRecord(page as any, ["stop"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("No recording in progress");
		}
	});

	test("pause fails if not recording", async () => {
		const page = createMockPage();
		if (isRecording()) stopSession();

		const result = await handleRecord(page as any, ["pause"]);
		expect(result.ok).toBe(false);
	});

	test("resume fails if not recording", async () => {
		const page = createMockPage();
		if (isRecording()) stopSession();

		const result = await handleRecord(page as any, ["resume"]);
		expect(result.ok).toBe(false);
	});

	test("pause and resume during recording", async () => {
		const page = createMockPage();
		if (isRecording()) stopSession();

		await handleRecord(page as any, startArgs);

		const pauseResult = await handleRecord(page as any, ["pause"]);
		expect(pauseResult.ok).toBe(true);

		const resumeResult = await handleRecord(page as any, ["resume"]);
		expect(resumeResult.ok).toBe(true);

		// Clean up
		await handleRecord(page as any, ["stop"]);
	});

	test("double pause fails", async () => {
		const page = createMockPage();
		if (isRecording()) stopSession();

		await handleRecord(page as any, startArgs);
		await handleRecord(page as any, ["pause"]);

		const result = await handleRecord(page as any, ["pause"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("already paused");
		}

		// Clean up
		stopSession();
	});

	test("resume when not paused fails", async () => {
		const page = createMockPage();
		if (isRecording()) stopSession();

		await handleRecord(page as any, startArgs);

		const result = await handleRecord(page as any, ["resume"]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("not paused");
		}

		// Clean up
		await handleRecord(page as any, ["stop"]);
	});
});
