import { t } from "@boathook/i18n";
import { z } from "incur";
import { pluginIdSchema } from "../plugins/manifest.ts";
import {
	durationMs,
	milliseconds,
	positiveDurationMs,
	stopDuration,
	unlimited,
} from "../runtime/duration.ts";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "../runtime/timeout.ts";
import { environmentSchema, permissionSchema } from "./schema.ts";
import { follow, global, settingsSchema, snapshot } from "./settings.ts";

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

const retention = snapshot(
	z.string().refine((value) => durationMs.safeParse(value).success, {
		error: () => t("config.schema.useDurationLikeDHOr"),
	}),
	{ preserveMissing: true },
);
const deletion = z
	.string()
	.refine(
		(value) =>
			value === unlimited || positiveDurationMs.safeParse(value).success,
		{ error: () => t("config.schema.idleDeletion") },
	);
const countLimit = z.union([z.int().positive(), z.literal(unlimited)], {
	error: () => t("config.schema.countLimit"),
});
const commandTimeout = z.string().refine(
	(value) => {
		if (!/^\d+(ms|[smhd])$/.test(value)) return false;
		const duration = milliseconds(value);
		return duration > 0 && duration <= MAX_TIMEOUT_MS;
	},
	{ error: () => t("config.schema.commandTimeout") },
);

export const fields = {
	language: global(z.enum(["en", "zh-CN"]), "request", "en"),
	browser: {
		headed: snapshot(z.boolean(), { fallback: false }),
		args: snapshot(z.array(chromeArg), { fallback: [] }),
		proxy: snapshot(proxySchema, { sensitive: true, preserveMissing: true }),
	},
	session: {
		startUrl: snapshot(z.string().url(), {
			sensitive: true,
			preserveMissing: true,
		}),
		maxConcurrentInstances: global(countLimit, "live", 20),
		stopIfIdleFor: follow(stopDuration),
		deleteIfIdleFor: global(deletion, "live"),
	},
	template: {
		maxSavedCount: global(countLimit, "live", unlimited),
	},
	commands: {
		timeout: snapshot(commandTimeout, {
			fallback: `${DEFAULT_TIMEOUT_MS / 1000}s`,
		}),
	},
	artifacts: {
		retention: {
			default: retention,
			screenshots: retention,
			traces: retention,
			videos: retention,
		},
	},
	environments: snapshot(z.record(z.string(), environmentSchema), {
		sensitive: true,
		preserveMissing: true,
	}),
	permissions: snapshot(z.record(z.string(), permissionSchema), {
		sensitive: true,
		preserveMissing: true,
	}),
	login: snapshot(loginSchema, { sensitive: true, preserveMissing: true }),
	plugins: follow(plugins, { sensitive: true }),
};

export const configInputSchema = settingsSchema(fields, "session");
export const localConfigSchema = settingsSchema(fields, "global");
export const languageConfig = z.object({
	language: localConfigSchema.shape.language,
});
