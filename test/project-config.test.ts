import { describe, expect, test } from "bun:test";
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
	test("accepts configuration with only login environments", () => {
		const result = configInputSchema.safeParse(MINIMAL_ENVS);
		expect(result.success).toBe(true);
	});
});
