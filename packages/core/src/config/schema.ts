import { z } from "incur";
import type { configInputSchema } from "./fields.ts";

export const TRUST_PROJECT_CONFIG_ENV = "BOATHOOK_TRUST_PROJECT_CONFIG";

const urlContains = z.strictObject({ urlContains: z.string() });
const urlPattern = z.strictObject({ urlPattern: z.string() });
const elementVisible = z.strictObject({ elementVisible: z.string() });

export const environmentSchema = z.strictObject({
	loginUrl: z.string().url(),
	userEnvVar: z.string().min(1),
	passEnvVar: z.string().min(1),
	usernameField: z.string().optional(),
	passwordField: z.string().optional(),
	submitButton: z.string().optional(),
	successCondition: z.union([urlContains, urlPattern, elementVisible]),
});
export type EnvironmentConfig = z.infer<typeof environmentSchema>;

const assertConditionSchema = z.union([
	z.strictObject({ visible: z.string() }),
	z.strictObject({ notVisible: z.string() }),
	z.strictObject({ textContains: z.string() }),
	z.strictObject({ textNotContains: z.string() }),
	urlContains,
	urlPattern,
	z.strictObject({
		elementText: z.strictObject({ selector: z.string(), contains: z.string() }),
	}),
	z.strictObject({
		elementCount: z.strictObject({
			selector: z.string(),
			count: z.number().int().nonnegative(),
		}),
	}),
]);
export type AssertCondition = z.infer<typeof assertConditionSchema>;

export const permissionSchema = z.strictObject({
	page: z.string(),
	granted: assertConditionSchema,
	denied: assertConditionSchema,
});

export type CommandConfig = Pick<
	z.infer<typeof configInputSchema>,
	"environments" | "permissions" | "artifacts"
> & {
	timeout?: number;
	projectDir?: string;
};

export function trustsConfiguredLogin(): boolean {
	const value = process.env[TRUST_PROJECT_CONFIG_ENV];
	return value === "1" || value === "true";
}
