import { t } from "@boathook/i18n";
import { z } from "incur";
import { pluginIdSchema } from "../plugins/manifest.ts";
import { positiveDurationMs, stopDurationMs } from "../runtime/duration.ts";
import { commandSettingsSchema } from "./schema.ts";

export const languageConfig = z.object({
	language: z.enum(["en", "zh-CN"]).optional(),
});

const chromeArg = z
	.string()
	.regex(/^--[a-zA-Z0-9][a-zA-Z0-9_-]*(?:=.*)?$/, {
		error: () => t("config.session.useFlagOrFlagValueOnly"),
	})
	.refine((arg) => !arg.includes("\0"), {
		error: () => t("config.session.launchArgumentsCannotContainNullCharacters"),
	})
	.refine(
		(arg) =>
			!/^--(?:user-data-dir|profile-directory|remote-debugging-[\w-]+|boathook-instance|headless|user-agent|proxy-server|proxy-bypass-list)(?:=|$)/i.test(
				arg,
			),
		{ error: () => t("config.session.thisParameterManagedBy") },
	);

export const pluginSchema = z.strictObject({
	id: pluginIdSchema,
	entry: z.string().min(1).optional(),
	enabled: z.boolean().default(true),
	options: z.json().optional(),
});
const proxySchema = z.strictObject({
	server: z.string().url(),
	enabled: z.boolean().default(true),
	bypass: z.string().optional(),
	username: z.string().optional(),
	password: z.string().optional(),
});

export const browserSchema = z.strictObject({
	chrome: z.strictObject({ args: z.array(chromeArg) }).optional(),
	proxy: proxySchema.optional(),
});
export const loginSchema = z.strictObject({
	check: z.string().min(1),
	input: z.json().optional(),
});

// An omitted list inherits plugins. An empty list opts out, including on reopen.
const plugins = z
	.array(pluginSchema)
	.refine(
		(items) => new Set(items.map((item) => item.id)).size === items.length,
		{ error: () => t("config.session.pluginIdsInConfigurationMustBe") },
	);
const sessionPolicy = z.strictObject({
	stopIfIdleFor: stopDurationMs.optional(),
});
export const configInputSchema = z.strictObject({
	...commandSettingsSchema.shape,
	url: z.string().url().optional(),
	headed: z.boolean().optional(),
	browser: browserSchema.optional(),
	login: loginSchema.optional(),
	session: sessionPolicy.optional(),
	plugins: plugins.optional(),
});
export const localConfigSchema = configInputSchema.extend({
	...languageConfig.shape,
	session: sessionPolicy
		.extend({ deleteIfIdleFor: positiveDurationMs.optional() })
		.optional(),
});
