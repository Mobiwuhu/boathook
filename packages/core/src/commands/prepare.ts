import type { z } from "zod";
export type Schema = z.core.JSONSchema.JSONSchema;
type Field = Schema | boolean | undefined;

export function longFlag(name: string): string {
	return `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

export function schemaFields(root?: Schema) {
	function resolveField(
		field: Field,
		seen = new Set<Schema>(),
	): Schema | undefined {
		if (!field || typeof field !== "object" || seen.has(field)) return;
		seen.add(field);
		if (field.$ref?.startsWith("#/$defs/")) {
			const key = field.$ref
				.slice("#/$defs/".length)
				.replaceAll("~1", "/")
				.replaceAll("~0", "~");
			return { ...resolveField(root?.$defs?.[key], seen), ...field };
		}
		if (field.anyOf?.length === 2) {
			const [a, b] = field.anyOf;
			if (a?.type === "null") return resolveField(b, seen);
			if (b?.type === "null") return resolveField(a, seen);
		}
		if (field.type === "array" && !Array.isArray(field.items))
			return {
				...field,
				callerPath: resolveField(field.items, seen)?.callerPath,
			};
		return field;
	}
	return Object.entries(resolveField(root)?.properties ?? {}).map(
		([name, field]) => [name, resolveField(field)] as const,
	);
}
