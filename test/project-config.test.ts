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
});
