import { z } from "incur";

type Policy = "global" | "follow" | "snapshot";
type Options<T = unknown> = { fallback?: T; sensitive?: boolean };
type Field = Options & {
	policy: Policy;
	schema: z.ZodType;
	applies: "request" | "live" | "startup";
};
type Group = { [name: string]: Group | Field };

export function global<S extends z.ZodType>(
	schema: S,
	applies: "request" | "live",
	fallback?: z.output<S>,
) {
	return { policy: "global", schema, applies, fallback } as const;
}

export function follow<S extends z.ZodType>(
	schema: S,
	options?: Options<z.output<S>>,
) {
	return { policy: "follow", schema, applies: "startup", ...options } as const;
}

export function snapshot<S extends z.ZodType>(
	schema: S,
	options?: Options<z.output<S>>,
) {
	return {
		policy: "snapshot",
		schema,
		applies: "startup",
		...options,
	} as const;
}

type Scope = "global" | "session";
type Shape<G extends Group, S extends Scope> = {
	[K in keyof G as G[K] extends { policy: "global" }
		? S extends "session"
			? never
			: K
		: G[K] extends Group
			? keyof Shape<G[K], S> extends never
				? never
				: K
			: K]: z.ZodOptional<
		G[K] extends Field
			? G[K]["schema"]
			: G[K] extends Group
				? z.ZodObject<Shape<G[K], S>>
				: never
	>;
};

function isField(node: Group | Field): node is Field {
	return typeof node.policy === "string";
}

function settingsShape<G extends Group, S extends Scope>(
	group: G,
	scope: S,
): Shape<G, S> {
	const shape: Record<string, z.ZodType> = {};
	for (const [name, node] of Object.entries(group)) {
		if (isField(node)) {
			if (scope === "global" || node.policy !== "global")
				shape[name] = node.schema.optional();
		} else {
			const child = settingsShape(node, scope);
			if (Object.keys(child).length)
				shape[name] = z.strictObject(child).optional();
		}
	}
	return shape as Shape<G, S>;
}

export function settingsSchema<G extends Group, S extends Scope>(
	group: G,
	scope: S,
) {
	return z.strictObject(settingsShape(group, scope));
}

// Only declared groups are traversed. A field can itself be an array or an opaque object.
export function mapSettings(
	group: Group,
	select: (field: Field, path: string) => unknown,
	prefix = "",
): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const [name, node] of Object.entries(group)) {
		const path = prefix + name;
		if (isField(node)) {
			const value = select(node, path);
			if (value !== undefined) result[name] = value;
		} else {
			const child = mapSettings(node, select, `${path}.`);
			if (Object.keys(child).length) result[name] = child;
		}
	}
	return result;
}

export function settingAt(value: unknown, path: string) {
	for (const key of path.split(".")) {
		if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
			return;
		value = (value as Record<string, unknown>)[key];
	}
	return value;
}
