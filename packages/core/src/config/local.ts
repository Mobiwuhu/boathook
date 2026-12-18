import { AsyncLocalStorage } from "node:async_hooks";
import { t, withLanguage } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import { positiveDurationMs } from "../runtime/duration.ts";
import { localConfigPath } from "../storage/paths.ts";

const languageConfig = z.object({
	language: z.enum(["en", "zh-CN"]).optional(),
});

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
export const browserDefaults = z.strictObject({
	chrome: z.strictObject({ args: z.array(chromeArg) }).optional(),
});
// Only the installer supplies defaults. Omitting a rule must disable it.
const localSessionPolicy = z.strictObject({
	stopIfIdleFor: positiveDurationMs.optional(),
	deleteIfIdleFor: positiveDurationMs.optional(),
});
const localConfigSchema = z.strictObject({
	...languageConfig.shape,
	browser: browserDefaults.optional(),
	session: localSessionPolicy.optional(),
});

export type LocalConfig = z.infer<typeof localConfigSchema>;

type LocalConfigSource = {
	path: string;
	raw: unknown;
	language?: LocalConfig["language"];
	error?: unknown;
};

const invocationConfig = new AsyncLocalStorage<LocalConfigSource>();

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
	const source = await readLocalConfigSource();
	const invoke = () => withLanguage(source.language, run);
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
	return (await readLocalConfig(source)).session?.deleteIfIdleFor;
}
