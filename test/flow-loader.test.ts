import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	discoverFlowDirectories,
	loadFlowFile,
	loadFlowsFromDirectories,
	resolveFlow,
} from "../packages/core/src/flows/loader.ts";

let testDir: string;

beforeEach(() => {
	testDir = join(tmpdir(), `boathook-flow-loader-test-${Date.now()}`);
	mkdirSync(testDir, { recursive: true });
});

afterEach(() => {
	rmSync(testDir, { recursive: true, force: true });
});

// --- loadFlowFile ---

describe("loadFlowFile", () => {
	test("loads a valid flow file", () => {
		const flowPath = join(testDir, "checkout.json");
		writeFileSync(
			flowPath,
			JSON.stringify({
				description: "Checkout flow",
				variables: ["base_url"],
				steps: [
					{ command: "goto", input: { url: "{{base_url}}/checkout" } },
					{ command: "click", input: { name: "Place Order" } },
				],
			}),
		);

		const { flow, error } = loadFlowFile(flowPath);
		expect(error).toBeNull();
		expect(flow).not.toBeNull();
		expect(flow?.description).toBe("Checkout flow");
		expect(flow?.variables).toEqual(["base_url"]);
		expect(flow?.steps).toHaveLength(2);
	});

	test("loads a minimal flow file (steps only)", () => {
		const flowPath = join(testDir, "simple.json");
		writeFileSync(
			flowPath,
			JSON.stringify({
				steps: [{ command: "goto", input: { url: "https://example.com" } }],
			}),
		);

		const { flow, error } = loadFlowFile(flowPath);
		expect(error).toBeNull();
		expect(flow).not.toBeNull();
		expect(flow?.steps).toHaveLength(1);
		expect(flow?.description).toBeUndefined();
		expect(flow?.variables).toBeUndefined();
	});

	test("returns error for invalid JSON", () => {
		const flowPath = join(testDir, "bad.json");
		writeFileSync(flowPath, "{ not valid json }");

		const { flow, error } = loadFlowFile(flowPath);
		expect(flow).toBeNull();
		expect(error).toContain("bad.json");
		expect(error).toContain("parse");
	});

	test("returns error for missing steps", () => {
		const flowPath = join(testDir, "no-steps.json");
		writeFileSync(flowPath, JSON.stringify({ description: "Missing steps" }));

		const { flow, error } = loadFlowFile(flowPath);
		expect(flow).toBeNull();
		expect(error).toContain("steps");
	});

	test("returns error for empty steps array", () => {
		const flowPath = join(testDir, "empty-steps.json");
		writeFileSync(flowPath, JSON.stringify({ steps: [] }));

		const { flow, error } = loadFlowFile(flowPath);
		expect(flow).toBeNull();
		expect(error).toContain("steps");
	});

	test("returns error for invalid step type", () => {
		const flowPath = join(testDir, "bad-step.json");
		writeFileSync(
			flowPath,
			JSON.stringify({ steps: [{ invalidAction: "foo" }] }),
		);

		const { flow, error } = loadFlowFile(flowPath);
		expect(flow).toBeNull();
		expect(error).toContain("steps[0]");
	});

	test("returns error for non-existent file", () => {
		const { flow, error } = loadFlowFile(join(testDir, "missing.json"));
		expect(flow).toBeNull();
		expect(error).toContain("missing.json");
	});

	test("accepts wipe step", () => {
		const flowPath = join(testDir, "wipe-flow.json");
		writeFileSync(
			flowPath,
			JSON.stringify({
				description: "Login page renders for unauthenticated users",
				steps: [
					{ command: "wipe" },
					{ command: "goto", input: { url: "https://example.com/login" } },
					{
						command: "assert",
						input: { type: "text-contains", operands: ["Log in"] },
					},
				],
			}),
		);

		const { flow, error } = loadFlowFile(flowPath);
		expect(error).toBeNull();
		expect(flow).not.toBeNull();
		expect(flow?.steps).toHaveLength(3);
	});

	test("validates nested if/while steps", () => {
		const flowPath = join(testDir, "conditional.json");
		writeFileSync(
			flowPath,
			'{"steps":[{"if":{"condition":{"elementVisible":"#modal"},"then":[{"command":"click","input":{"name":"Close"}}]}}]}',
		);

		const { flow, error } = loadFlowFile(flowPath);
		expect(error).toBeNull();
		expect(flow).not.toBeNull();
	});

	test("includes filename in error messages", () => {
		const flowPath = join(testDir, "my-flow.json");
		writeFileSync(flowPath, JSON.stringify({ steps: [{ badStep: true }] }));

		const { error } = loadFlowFile(flowPath);
		expect(error).toContain("my-flow.json");
	});
});

// --- discoverFlowDirectories ---

describe("discoverFlowDirectories", () => {
	test("returns local flows from the project directory", () => {
		const flowsDir = join(testDir, "flows");
		mkdirSync(flowsDir);

		const dirs = discoverFlowDirectories(testDir);
		expect(dirs).toContainEqual(
			expect.objectContaining({ path: flowsDir, type: "local" }),
		);
	});

	test("returns empty array when no flows directory exists", () => {
		const dirs = discoverFlowDirectories(testDir);
		// Filter out global dir which may or may not exist
		const localDirs = dirs.filter((d) => d.type === "local");
		expect(localDirs).toHaveLength(0);
	});

	test("returns empty array when the project directory is omitted", () => {
		const dirs = discoverFlowDirectories();
		const localDirs = dirs.filter((d) => d.type === "local");
		expect(localDirs).toHaveLength(0);
	});
});

// --- loadFlowsFromDirectories ---

describe("loadFlowsFromDirectories", () => {
	test("loads all JSON files from a directory", () => {
		const flowsDir = join(testDir, "flows");
		mkdirSync(flowsDir);
		writeFileSync(
			join(flowsDir, "login.json"),
			JSON.stringify({
				steps: [{ command: "goto", input: { url: "/login" } }],
			}),
		);
		writeFileSync(
			join(flowsDir, "checkout.json"),
			JSON.stringify({
				description: "Checkout",
				steps: [{ command: "goto", input: { url: "/checkout" } }],
			}),
		);

		const { flows, errors } = loadFlowsFromDirectories([
			{ path: flowsDir, type: "local" },
		]);
		expect(errors).toHaveLength(0);
		expect(Object.keys(flows)).toContain("login");
		expect(Object.keys(flows)).toContain("checkout");
		expect(flows.checkout.description).toBe("Checkout");
	});

	test("ignores non-JSON files", () => {
		const flowsDir = join(testDir, "flows");
		mkdirSync(flowsDir);
		writeFileSync(
			join(flowsDir, "valid.json"),
			JSON.stringify({ steps: [{ command: "goto", input: { url: "/page" } }] }),
		);
		writeFileSync(join(flowsDir, "readme.md"), "# Not a flow");
		writeFileSync(join(flowsDir, "script.ts"), "console.log('hi')");

		const { flows, errors } = loadFlowsFromDirectories([
			{ path: flowsDir, type: "local" },
		]);
		expect(errors).toHaveLength(0);
		expect(Object.keys(flows)).toEqual(["valid"]);
	});

	test("derives flow name from filename without extension", () => {
		const flowsDir = join(testDir, "flows");
		mkdirSync(flowsDir);
		writeFileSync(
			join(flowsDir, "my-flow-name.json"),
			JSON.stringify({ steps: [{ command: "goto", input: { url: "/page" } }] }),
		);

		const { flows } = loadFlowsFromDirectories([
			{ path: flowsDir, type: "local" },
		]);
		expect(Object.keys(flows)).toEqual(["my-flow-name"]);
	});

	test("higher-precedence directory wins on name collision", () => {
		const localDir = join(testDir, "local-flows");
		const globalDir = join(testDir, "global-flows");
		mkdirSync(localDir);
		mkdirSync(globalDir);

		writeFileSync(
			join(localDir, "smoke.json"),
			JSON.stringify({
				description: "Local smoke",
				steps: [{ command: "goto", input: { url: "/local" } }],
			}),
		);
		writeFileSync(
			join(globalDir, "smoke.json"),
			JSON.stringify({
				description: "Global smoke",
				steps: [{ command: "goto", input: { url: "/global" } }],
			}),
		);

		const { flows } = loadFlowsFromDirectories([
			{ path: localDir, type: "local" },
			{ path: globalDir, type: "global" },
		]);
		expect(flows.smoke.description).toBe("Local smoke");
	});

	test("collects errors without stopping", () => {
		const flowsDir = join(testDir, "flows");
		mkdirSync(flowsDir);
		writeFileSync(
			join(flowsDir, "good.json"),
			JSON.stringify({ steps: [{ command: "goto", input: { url: "/page" } }] }),
		);
		writeFileSync(join(flowsDir, "bad.json"), "not json");
		writeFileSync(
			join(flowsDir, "also-good.json"),
			JSON.stringify({
				steps: [{ command: "click", input: { name: "Submit" } }],
			}),
		);

		const { flows, errors } = loadFlowsFromDirectories([
			{ path: flowsDir, type: "local" },
		]);
		expect(Object.keys(flows)).toContain("good");
		expect(Object.keys(flows)).toContain("also-good");
		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toContain("bad.json");
	});

	test("returns sources map with correct entries", () => {
		const localDir = join(testDir, "local-flows");
		const globalDir = join(testDir, "global-flows");
		mkdirSync(localDir);
		mkdirSync(globalDir);

		writeFileSync(
			join(localDir, "local-flow.json"),
			JSON.stringify({
				steps: [{ command: "goto", input: { url: "/local" } }],
			}),
		);
		writeFileSync(
			join(globalDir, "global-flow.json"),
			JSON.stringify({
				steps: [{ command: "goto", input: { url: "/global" } }],
			}),
		);

		const { sources } = loadFlowsFromDirectories([
			{ path: localDir, type: "local" },
			{ path: globalDir, type: "global" },
		]);
		expect(sources.get("local-flow")).toEqual({
			path: join(localDir, "local-flow.json"),
			directory: "local",
		});
		expect(sources.get("global-flow")).toEqual({
			path: join(globalDir, "global-flow.json"),
			directory: "global",
		});
	});

	test("rejects flow files with invalid names", () => {
		const flowsDir = join(testDir, "flows");
		mkdirSync(flowsDir);
		writeFileSync(
			join(flowsDir, ".hidden.json"),
			JSON.stringify({ steps: [{ command: "goto", input: { url: "/page" } }] }),
		);
		writeFileSync(
			join(flowsDir, "valid.json"),
			JSON.stringify({ steps: [{ command: "goto", input: { url: "/page" } }] }),
		);

		const { flows, errors } = loadFlowsFromDirectories([
			{ path: flowsDir, type: "local" },
		]);
		expect(Object.keys(flows)).toEqual(["valid"]);
		expect(errors.length).toBeGreaterThan(0);
		expect(errors[0]).toContain(".hidden");
	});

	test("handles empty directory", () => {
		const flowsDir = join(testDir, "flows");
		mkdirSync(flowsDir);

		const { flows, errors } = loadFlowsFromDirectories([
			{ path: flowsDir, type: "local" },
		]);
		expect(Object.keys(flows)).toHaveLength(0);
		expect(errors).toHaveLength(0);
	});
});

test("looks up project names and caller-relative paths", () => {
	mkdirSync(join(testDir, "flows"));
	const definition = { steps: [{ command: "title" }] };
	writeFileSync(
		join(testDir, "flows", "named.json"),
		JSON.stringify(definition),
	);
	expect(resolveFlow("named", testDir)).toEqual({
		flow: definition,
		error: null,
	});
	expect(resolveFlow("./flows/named.json", undefined, testDir)).toEqual({
		flow: definition,
		error: null,
	});
});
