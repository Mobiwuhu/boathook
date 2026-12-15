import { describe, expect, test } from "bun:test";
import { z } from "incur";
import { flowSchema } from "../packages/core/src/config/schema.ts";
import { configInputSchema } from "../packages/core/src/config/session.ts";

const MINIMAL_ENVS = {
	environments: {
		staging: {
			loginUrl: "https://example.com/login",
			userEnvVar: "U",
			passEnvVar: "P",
			successCondition: { urlContains: "/dashboard" },
		},
	},
};

describe("Flow file schema", () => {
	test("accepts command, arguments and per-step targeting", () => {
		expect(
			flowSchema.safeParse({
				variables: ["name"],
				steps: [
					{
						command: "plugin fixture check",
						input: { name: "{{name}}" },
						tab: "t-fixture",
						snapshotId: "s-fixture",
						timeout: 50,
						json: false,
					},
				],
			}).success,
		).toBe(true);
	});

	test.each([
		{ steps: [] },
		{ steps: [{ goto: "https://example.test" }] },
		{ steps: [{ cmd: "click", args: [1] }] },
		{ steps: [{ command: "title", session: "other" }] },
		{ steps: [{ command: "url", timeout: 0 }] },
	])("rejects invalid flow input %j", (flow) => {
		expect(flowSchema.safeParse(flow).success).toBe(false);
	});

	test("session config has no flow definitions", () => {
		expect(
			configInputSchema.safeParse({
				flows: { check: { steps: [{ command: "title" }] } },
			}).success,
		).toBe(false);
	});
});

describe("Project config — permissions", () => {
	test("accepts config with permissions", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			permissions: {
				"Create User": {
					page: "{{base_url}}/admin/users/new",
					granted: { visible: "form.create-user" },
					denied: { textContains: "Access denied" },
				},
			},
		});
		expect(result.success).toBe(true);
	});

	test("rejects permission missing page", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			permissions: {
				"Create User": {
					granted: { visible: "form" },
					denied: { textContains: "denied" },
				},
			},
		});
		expect(result.success).toBe(false);
		if (result.error)
			expect(z.prettifyError(result.error)).toContain("Create User");
		if (result.error) expect(z.prettifyError(result.error)).toContain("page");
	});

	test("rejects permission missing granted", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			permissions: {
				"Create User": {
					page: "/admin",
					denied: { textContains: "denied" },
				},
			},
		});
		expect(result.success).toBe(false);
		if (result.error)
			expect(z.prettifyError(result.error)).toContain("Create User");
		if (result.error)
			expect(z.prettifyError(result.error)).toContain("granted");
	});

	test("rejects permission missing denied", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			permissions: {
				"Create User": {
					page: "/admin",
					granted: { visible: "form" },
				},
			},
		});
		expect(result.success).toBe(false);
		if (result.error)
			expect(z.prettifyError(result.error)).toContain("Create User");
		if (result.error) expect(z.prettifyError(result.error)).toContain("denied");
	});

	test("accepts all valid assert conditions in permissions", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			permissions: {
				P1: {
					page: "/p1",
					granted: { visible: ".btn" },
					denied: { notVisible: ".btn" },
				},
				P2: {
					page: "/p2",
					granted: { textContains: "yes" },
					denied: { textNotContains: "yes" },
				},
				P3: {
					page: "/p3",
					granted: { urlContains: "/ok" },
					denied: { urlPattern: "^/denied" },
				},
				P4: {
					page: "/p4",
					granted: { elementText: { selector: "h1", contains: "OK" } },
					denied: { elementCount: { selector: ".err", count: 1 } },
				},
			},
		});
		expect(result.success).toBe(true);
	});
});

describe("Project config — healthcheck", () => {
	test("accepts config with healthcheck", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			healthcheck: {
				pages: [
					{
						url: "{{base_url}}/api/health",
						name: "API Health",
						screenshot: false,
					},
					{ url: "{{base_url}}/dashboard", name: "Dashboard" },
				],
			},
		});
		expect(result.success).toBe(true);
	});

	test("rejects healthcheck with empty pages", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			healthcheck: { pages: [] },
		});
		expect(result.success).toBe(false);
		if (result.error)
			expect(z.prettifyError(result.error)).toContain("healthcheck");
		if (result.error) expect(z.prettifyError(result.error)).toContain("pages");
	});

	test("rejects healthcheck page missing url", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			healthcheck: {
				pages: [{ name: "Missing URL" }],
			},
		});
		expect(result.success).toBe(false);
		if (result.error) expect(z.prettifyError(result.error)).toContain("url");
	});

	test("accepts healthcheck pages with assertions", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			healthcheck: {
				pages: [
					{
						url: "{{base_url}}/health",
						assertions: [{ textContains: "ok" }],
					},
				],
			},
		});
		expect(result.success).toBe(true);
	});
});

describe("Project config — optional settings", () => {
	test("accepts configuration with only login environments", () => {
		const result = configInputSchema.safeParse(MINIMAL_ENVS);
		expect(result.success).toBe(true);
	});

	test("accepts permissions and healthcheck together", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			permissions: {
				"Create User": {
					page: "/admin",
					granted: { visible: "form" },
					denied: { textContains: "denied" },
				},
			},
			healthcheck: {
				pages: [{ url: "{{base_url}}/health" }],
			},
		});
		expect(result.success).toBe(true);
	});
});
