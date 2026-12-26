import { AsyncLocalStorage } from "node:async_hooks";
import { t, withLanguage } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { idleDurationMs, unlimited } from "../runtime/duration.ts";
import { localConfigPath } from "../storage/paths.ts";
import { fields, languageConfig, localConfigSchema } from "./fields.ts";
import { mapSettings, settingAt } from "./settings.ts";

export type LocalConfig = z.infer<typeof localConfigSchema>;

type LocalConfigSource = {
	path: string;
	raw: unknown;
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

export async function readLocalConfigSource(): Promise<LocalConfigSource> {
	const path = localConfigPath();
	const current = invocationConfig.getStore();
	if (current?.path === path) return current;
	try {
		const raw: unknown = Bun.JSONC.parse(await Bun.file(path).text());
		// Diagnostics can use a valid language even if another setting is invalid.
		const language = languageConfig.safeParse(raw).data?.language;
		return { path, raw, language };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { path, raw: {} };
		return { path, raw: undefined, error };
	}
}

export async function withLocalConfig<T>(run: () => T, live = false) {
	// Each invocation (including a batch row) owns one fresh settings snapshot.
	const source = await invocationConfig.exit(readLocalConfigSource);
	const invoke = () => withLanguage(globalSettings(source).language, run);
	return live ? invoke() : invocationConfig.run(source, invoke);
}

export async function readLocalConfig(
	source?: LocalConfigSource,
): Promise<LocalConfig> {
	const { path, raw, error } = source ?? (await readLocalConfigSource());
	const result = localConfigSchema.safeParse(raw);
	if (result.success) return result.data;
	const detail = error
		? ((error as NodeJS.ErrnoException).code ??
			t("config.session.invalidJsonOrJsonc"))
		: z.prettifyError(result.error);
	throw new CommandError(
		"INVALID_CONFIG",
		t("config.session.failedReadLocalConfiguration", { path, detail }),
	);
}

export async function readIdleDeletionMs(source?: LocalConfigSource) {
	const settings = globalSettings(await readLocalConfig(source));
	return idleDurationMs(settings.session?.deleteIfIdleFor);
}

export async function readConcurrentSessionLimit() {
	const settings = globalSettings(await readLocalConfig());
	return settings.session?.maxConcurrentInstances ?? unlimited;
}
