import { AsyncLocalStorage } from "node:async_hooks";
import { t, withLanguage } from "@boathook/i18n";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import type { z } from "zod";
import { idleDurationMs, unlimited } from "../runtime/duration.ts";
import { storage } from "../storage/index.ts";
import { stateRoot } from "../storage/paths.ts";
import { fields, languageConfig, localConfigSchema } from "./fields.ts";
import { mapSettings, settingAt } from "./settings.ts";

export type LocalConfig = z.infer<typeof localConfigSchema>;

type LocalConfigSource = {
	path: string;
	document?: { source: string; revision: number };
	raw?: unknown;
	language?: LocalConfig["language"];
	error?: unknown;
};

const invocationConfig = new AsyncLocalStorage<LocalConfigSource>();

// These settings remain live and never enter a session record.
export function globalSettings(input: LocalConfig): LocalConfig {
	return mapSettings(fields, (field, path) => {
		if (field.policy === "global")
			return settingAt(input, path) ?? field.fallback;
	});
}

function parseSettings(source: string): unknown {
	// Bun.JSONC.parse accepts trailing input (including a second object).
	// Strip comments and trailing commas outside strings, then require
	// JSON.parse to consume the entire document. Keep {,} and [,] invalid.
	if (source.includes("\0")) throw new SyntaxError();
	const uncommented = source
		.replace(/^\uFEFF/, "")
		.replace(
			/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
			(token) => (token.startsWith("/") ? " " : token),
		);
	return JSON.parse(
		uncommented.replace(
			/"(?:[^"\\]|\\[\s\S])*"|[{[][ \t\n\r]*,|,(?=[ \t\n\r]*[}\]])/g,
			(token) => (token === "," ? "" : token),
		),
	);
}

export async function readLocalConfigSource(): Promise<LocalConfigSource> {
	const store = storage().settings(stateRoot());
	const path = store.location;
	const current = invocationConfig.getStore();
	if (current?.path === path) return current;
	try {
		const document = store.read() ?? { source: "{}", revision: 0 };
		const raw = parseSettings(document.source);
		// Diagnostics can use a valid language even if another setting is invalid.
		const language = languageConfig.safeParse(raw).data?.language;
		return { path, document, raw, language };
	} catch (error) {
		// Offline diagnostics and stop must still work without readable defaults.
		return { path, error };
	}
}

export async function withLocalConfig<T>(run: () => T, live = false) {
	// Each invocation (including a batch row) owns one fresh settings snapshot.
	const source = await invocationConfig.exit(readLocalConfigSource);
	const invoke = () => withLanguage(globalSettings(source).language, run);
	return live ? invoke() : invocationConfig.run(source, invoke);
}

function checkedSettings({ path, document, raw, error }: LocalConfigSource) {
	if (isCommandError(error)) throw error;
	const result = localConfigSchema.safeParse(raw);
	if (result.success && document) return { document, config: result.data };
	const detail =
		error || result.success
			? t("config.session.invalidJsonOrJsonc")
			: invalidSettings(result.error);
	throw new CommandError(
		"INVALID_CONFIG",
		t("config.session.failedReadLocalConfiguration", { path, detail }),
	);
}

function invalidSettings(error: z.ZodError) {
	// Never echo arbitrary keys or input values in global settings receipts.
	const path: string[] = [];
	let declaration: unknown = fields;
	for (const part of error.issues[0]?.path ?? []) {
		if (
			!declaration ||
			typeof declaration !== "object" ||
			"policy" in declaration ||
			typeof part !== "string" ||
			!Object.hasOwn(declaration, part)
		)
			break;
		path.push(part);
		declaration = Reflect.get(declaration, part);
	}
	return path.length
		? t("config.global.invalidField", { field: path.join(".") })
		: t("config.global.invalidSettings");
}

export async function readLocalConfig(
	source?: LocalConfigSource,
): Promise<LocalConfig> {
	return checkedSettings(source ?? (await readLocalConfigSource())).config;
}

export async function readGlobalDocument() {
	const source = await readLocalConfigSource();
	const { document } = checkedSettings(source);
	return { ...document, raw: source.raw };
}

export async function exportLocalConfig() {
	const { source, revision } = await readGlobalDocument();
	return { source, revision };
}

export function validateLocalConfig(source: string): LocalConfig {
	let raw: unknown;
	try {
		raw = parseSettings(source);
	} catch {
		throw new CommandError(
			"INVALID_CONFIG",
			t("config.session.invalidJsonOrJsonc"),
		);
	}
	const result = localConfigSchema.safeParse(raw);
	if (!result.success)
		throw new CommandError("INVALID_CONFIG", invalidSettings(result.error));
	return result.data;
}

export function applyLocalConfig(source: string, expected: number): number {
	validateLocalConfig(source);
	return storage().settings(stateRoot()).replace(source, expected);
}

export async function readIdleDeletionMs(source?: LocalConfigSource) {
	const settings = globalSettings(await readLocalConfig(source));
	return idleDurationMs(settings.session?.deleteIfIdleFor);
}

export async function readConcurrentSessionLimit() {
	const settings = globalSettings(await readLocalConfig());
	return settings.session?.maxConcurrentInstances ?? unlimited;
}
