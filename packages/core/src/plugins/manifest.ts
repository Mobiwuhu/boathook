import { isDeepStrictEqual } from "node:util";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import {
	type PluginManifest,
	pluginManifestSchema,
} from "@boathook/plugin-sdk/manifest";
import { z } from "incur";

export {
	commandWords,
	describePlugin,
	type PluginManifest,
	pluginIdentifier,
	pluginIdSchema,
	pluginManifestFile,
	pluginManifestSchema,
} from "@boathook/plugin-sdk/manifest";

export const sessionPluginManifestSchema = pluginManifestSchema.extend({
	source: z.string().optional(),
	entry: z.string(),
});
export type SessionPluginManifest = z.infer<typeof sessionPluginManifestSchema>;

export function assertPluginManifest(
	declared: unknown,
	actual: PluginManifest,
	source: string,
): void {
	const manifest = pluginManifestSchema.safeParse(declared);
	if (
		!manifest.success ||
		!isDeepStrictEqual(manifest.data, JSON.parse(JSON.stringify(actual)))
	)
		throw new CommandError(
			"INVALID_PLUGIN_MANIFEST",
			t("plugins.manifest.declaredEntryPointAndEntryPoint", {
				id: actual.id,
				source,
			}),
		);
}
