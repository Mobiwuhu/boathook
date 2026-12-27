import { t } from "@boathook/i18n";
import { z } from "zod";
import { pluginIdSchema } from "../plugins/manifest.ts";
import { milliseconds } from "../runtime/duration.ts";
import { configInputSchema, pluginSchema } from "./fields.ts";

// Reading a saved session needs the full schema, but no plugin installation
// or startup logic. Keep the same schema on both sides of the socket.
export const pluginFields = pluginSchema.extend({
	source: z.string().optional(),
});
export const savedPluginSchema = pluginFields.refine(
	({ enabled, entry }) => !enabled || entry !== undefined,
	{
		path: ["entry"],
		error: () => t("config.session.enabledPluginsRequireEntryFiles"),
	},
);

export const configSchema = configInputSchema.extend({
	projectDir: z.string(),
	defaulted: z.array(z.string()),
	overrides: z.strictObject({
		fields: z.array(z.string()),
		plugins: z.union([z.literal("all"), z.array(pluginIdSchema)]),
	}),
	plugins: z.array(savedPluginSchema),
});
export const sessionConfigSchema = configSchema.extend({
	revision: z.string(),
});
export type SessionConfig = z.infer<typeof sessionConfigSchema>;

export function commandTimeoutMs(config: SessionConfig) {
	const timeout = config.commands?.timeout;
	return timeout ? milliseconds(timeout) : undefined;
}
