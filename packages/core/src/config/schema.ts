import { z } from "zod";
import type { CommandTimeouts } from "../runtime/timeout.ts";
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

export type CommandConfig = Pick<
	z.infer<typeof configInputSchema>,
	"environments" | "artifacts"
> &
	CommandTimeouts & {
		projectDir?: string;
	};

export function trustsConfiguredLogin(): boolean {
	const value = process.env[TRUST_PROJECT_CONFIG_ENV];
	return value === "1" || value === "true";
}
