import { z } from "incur";
import { t } from "#i18n";
import { indexCommands } from "./plugin/input.ts";
import type {
	BoathookPlugin,
	PluginCommand,
	PluginInstance,
} from "./plugin/types.ts";

export const pluginManifestFile = "boathook.plugin.json";
export const pluginIdentifier = /^[\w][\w.-]*$/;
const reservedIds = new Set([
	"boathook",
	"list",
	"install",
	"enable",
	"disable",
	"help",
]);

export const pluginIdSchema = z
	.string()
	.regex(pluginIdentifier)
	.refine((id) => !reservedIds.has(id));

const jsonSchema = z.record(z.string(), z.unknown());
export const pluginManifestSchema = z
	.object({
		id: pluginIdSchema,
		version: z.string(),
		apiVersion: z.number().int(),
		optionsSchema: jsonSchema.optional(),
		commands: z.array(
			z.object({
				path: z.array(z.string().regex(pluginIdentifier)).min(1),
				scope: z.enum(["page", "session", "inspect"]),
				summary: z.string(),
				usage: z.string(),
				args: jsonSchema.optional(),
				flags: jsonSchema.optional(),
			}),
		),
	})
	.superRefine(({ commands }, ctx) => {
		try {
			indexCommands(commands.map(({ path }) => ({ name: path.join(" ") })));
		} catch (error) {
			ctx.addIssue({ code: "custom", message: String(error) });
		}
	});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export function commandWords(command: Pick<PluginCommand, "name">): string[] {
	return command.name.trim().split(/\s+/);
}

export function describePlugin(
	plugin: BoathookPlugin,
	instance: PluginInstance = plugin.create(),
): PluginManifest {
	const schemaOptions = { io: "input", unrepresentable: "any" } as const;
	return pluginManifestSchema.parse({
		id: plugin.name,
		version: plugin.version,
		apiVersion: plugin.apiVersion,
		optionsSchema:
			plugin.optionsSchema &&
			z.toJSONSchema(plugin.optionsSchema, schemaOptions),
		commands: (instance.commands ?? []).map((command) => {
			const { input, summary } = command;
			const path = commandWords(command);
			const args = input.args && z.toJSONSchema(input.args, schemaOptions);
			const flags = input.flags && z.toJSONSchema(input.flags, schemaOptions);
			const positionals = Object.keys(args?.properties ?? {}).map((name) =>
				args?.required?.includes(name) ? `<${name}>` : `[${name}]`,
			);
			return {
				path,
				scope: command.scope,
				summary,
				usage:
					command.usage ??
					[
						t("sdk.manifest.sessionNamePlugin"),
						plugin.name,
						...path,
						...positionals,
						...(flags ? ["[options]"] : []),
					].join(" "),
				args,
				flags,
			};
		}),
	});
}
