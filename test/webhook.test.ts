import { afterEach, describe, expect, mock, test } from "bun:test";
import { workflowsCommands } from "../packages/core/src/commands/definitions/workflows.ts";
import type { StepResult } from "../packages/core/src/flows/runner.ts";
import {
	formatFlowWebhookPayload,
	sendWebhook,
} from "../packages/core/src/flows/webhook.ts";
import { prepareCli } from "./support/commands.ts";

describe("formatFlowWebhookPayload", () => {
	test("formats a passing flow payload", () => {
		const results: StepResult[] = [
			{ stepNum: 1, description: "goto https://example.com", passed: true },
			{
				stepNum: 2,
				description: 'assert textContains "Welcome"',
				passed: true,
			},
		];
		const payload = formatFlowWebhookPayload("smoke-test", results, 1234);

		expect(payload.type).toBe("flow");
		expect(payload.name).toBe("smoke-test");
		expect(payload.status).toBe("passed");
		expect(payload.summary.total).toBe(2);
		expect(payload.summary.passed).toBe(2);
		expect(payload.summary.failed).toBe(0);
		expect(payload.duration_ms).toBe(1234);
		expect(payload.failures).toEqual([]);
		expect(payload.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	test("formats a failing flow payload with failure details", () => {
		const results: StepResult[] = [
			{ stepNum: 1, description: "goto https://example.com", passed: true },
			{
				stepNum: 2,
				description: 'assert textContains "Dashboard"',
				passed: false,
				error: "Text not found: Dashboard",
			},
			{ stepNum: 3, description: "screenshot", passed: true },
		];
		const payload = formatFlowWebhookPayload("login-flow", results, 5678);

		expect(payload.status).toBe("failed");
		expect(payload.summary.total).toBe(3);
		expect(payload.summary.passed).toBe(2);
		expect(payload.summary.failed).toBe(1);
		expect(payload.failures).toHaveLength(1);
		expect(payload.failures[0].step).toBe(2);
		expect(payload.failures[0].error).toBe("Text not found: Dashboard");
	});
});

describe("sendWebhook", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	test("POSTs JSON payload to the given URL", async () => {
		const fetchMock = mock(() =>
			Promise.resolve(new Response("OK", { status: 200 })),
		);
		globalThis.fetch = fetchMock;

		const payload = { type: "flow", name: "test", status: "passed" };
		await sendWebhook("https://hooks.example.com/test", payload);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://hooks.example.com/test");
		expect(init.method).toBe("POST");
		expect(init.headers["Content-Type"]).toBe("application/json");
		expect(JSON.parse(init.body)).toEqual(payload);
	});

	test("includes custom headers when provided", async () => {
		const fetchMock = mock(() =>
			Promise.resolve(new Response("OK", { status: 200 })),
		);
		globalThis.fetch = fetchMock;

		const payload = { type: "flow", name: "test", status: "passed" };
		await sendWebhook("https://hooks.example.com/test", payload, {
			Authorization: "Bearer secret",
		});

		const [, init] = fetchMock.mock.calls[0];
		expect(init.headers.Authorization).toBe("Bearer secret");
		expect(init.headers["Content-Type"]).toBe("application/json");
	});

	test("does not throw on fetch failure", async () => {
		globalThis.fetch = mock(() => Promise.reject(new Error("Network error")));

		const payload = { type: "flow", name: "test", status: "passed" };
		// Should not throw
		await sendWebhook("https://hooks.example.com/test", payload);
	});

	test("does not throw on non-2xx response", async () => {
		globalThis.fetch = mock(() =>
			Promise.resolve(new Response("Server Error", { status: 500 })),
		);

		const payload = { type: "flow", name: "test", status: "passed" };
		// Should not throw
		await sendWebhook("https://hooks.example.com/test", payload);
	});
});

describe("flow run --webhook", () => {
	test("accepts a URL and rejects an omitted value at the command boundary", () => {
		const prepare = (args: string[]) =>
			prepareCli(workflowsCommands.flow.actions.run, "flow run", [
				"smoke",
				...args,
			]);
		expect(prepare(["--webhook", "https://hooks.example.com/test"]).ok).toBe(
			true,
		);
		expect(prepare(["--webhook"])).toMatchObject({
			ok: false,
			code: "INVALID_ARGUMENTS",
		});
	});
});
