import { describe, expect, test } from "bun:test";
import { z } from "incur";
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

describe("Project config — optional settings", () => {
	test("rejects retired session settings", () => {
		const result = configInputSchema.safeParse({
			healthcheck: { pages: [{ url: "https://example.test/" }] },
		});
		expect(result.success).toBe(false);
		if (!result.success)
			expect(z.prettifyError(result.error)).toContain("healthcheck");
	});
	test("accepts configuration with only login environments", () => {
		const result = configInputSchema.safeParse(MINIMAL_ENVS);
		expect(result.success).toBe(true);
	});

	test("accepts permissions with login environments", () => {
		const result = configInputSchema.safeParse({
			...MINIMAL_ENVS,
			permissions: {
				"Create User": {
					page: "/admin",
					granted: { visible: "form" },
					denied: { textContains: "denied" },
				},
			},
		});
		expect(result.success).toBe(true);
	});
});
