import { z } from "incur";
import type { BoathookPlugin, PluginCommand } from "./plugin/types.ts";

export const pluginManifestFile = "boathook.plugin.json";
export const pluginIdentifier = /^[\w][\w.-]*$/;
const reservedIds = new Set([
	"boathook",
	"ls",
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
export const pluginManifestSchema = z.object({
	id: pluginIdSchema,
	version: z.string(),
	apiVersion: z.number().int().optional(),
	commands: z.array(
		z.object({
			path: z.array(z.string().regex(pluginIdentifier)).min(1),
			summary: z.string(),
			usage: z.string(),
			scope: z.enum(["session", "page"]).optional(),
			target: z.literal("page").optional(),
			updatesConfig: z.boolean(),
			args: jsonSchema.optional(),
			flags: jsonSchema.optional(),
		}),
	),
});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export function commandWords(command: Pick<PluginCommand, "name">): string[] {
	return command.name.trim().split(/\s+/);
}

export function describePlugin(plugin: BoathookPlugin): PluginManifest {
	const schemaOptions = { io: "input", unrepresentable: "any" } as const;
	return pluginManifestSchema.parse({
		id: plugin.name,
		version: plugin.version,
		apiVersion: plugin.apiVersion,
		commands: (plugin.commands ?? []).map((command) => {
			const { input, summary } = command;
			const path = commandWords(command);
			const args = input?.args && z.toJSONSchema(input.args, schemaOptions);
			const flags = input?.flags && z.toJSONSchema(input.flags, schemaOptions);
			const positionals = Object.keys(args?.properties ?? {}).map((name) =>
				args?.required?.includes(name) ? `<${name}>` : `[${name}]`,
			);
			return {
				path,
				summary,
				usage:
					command.usage ??
					[
						"boathook --session NAME plugin",
						plugin.name,
						...path,
						...positionals,
						...(flags ? ["[options]"] : []),
					].join(" "),
				scope: command.scope,
				target: command.target,
				updatesConfig: Boolean(command.configure),
				args,
				flags,
			};
		}),
	});
}
