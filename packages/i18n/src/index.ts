import { AsyncLocalStorage } from "node:async_hooks";
import { i18nString, type TranslateByString } from "typesafe-i18n";
import en from "./en.json";
import zh from "./zh-CN.json";

type Language = "en" | "zh-CN";
type Catalog = Record<keyof typeof en, string>;

// Escape literal braces in command examples before the library parses them.
const literals = { "\0": "\0", l: "{", r: "}", v: "" } as const;

function template(text: string) {
	return text.replace(/\{\{([a-zA-Z]\w*)\}\}|[{}\0]/g, (token, name) => {
		if (name) return `{${name}}`;
		if (token === "{") return "\0l";
		if (token === "}") return "\0r";
		return "\0\0";
	});
}

// Installed plugins can bundle their own copy of this package.
const scope = Symbol.for("@boathook/i18n/language");
const shared = globalThis as typeof globalThis & {
	[scope]?: AsyncLocalStorage<Language>;
};
shared[scope] ??= new AsyncLocalStorage<Language>();
const language = shared[scope];
const messages: Record<Language, Catalog> = { en, "zh-CN": zh };
const formatters: Partial<Record<Language, TranslateByString>> = {};

export function withLanguage<T>(value: unknown, run: () => T): T {
	return language.run(value === "zh-CN" ? "zh-CN" : "en", run);
}

export function getLanguage(): Language {
	return language.getStore() ?? "en";
}

export function t(
	key: keyof typeof en,
	values?: Record<string, unknown>,
): string {
	const locale = getLanguage();
	const message = messages[locale][key];
	if (!values && !message.includes("{{")) return message;
	formatters[locale] ??= i18nString(locale);
	// The library trims interpolated values. Pad them until rendering is done.
	const params = Object.fromEntries(
		Object.entries(values ?? {}).map(([name, value]) => [
			name,
			`\0v${String(value).replaceAll("\0", "\0\0")}\0v`,
		]),
	);
	return formatters[locale](template(message), params).replace(
		/\0([\0lrv])/g,
		(_, code: keyof typeof literals) => literals[code],
	);
}
