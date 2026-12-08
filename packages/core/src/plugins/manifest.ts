import { isDeepStrictEqual } from "node:util";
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
			`插件 ${actual.id} 的声明与入口不一致，请重新生成清单并打包。${source}`,
		);
}
