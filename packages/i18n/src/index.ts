import { AsyncLocalStorage } from "node:async_hooks";
import { i18nObject } from "typesafe-i18n";
import en from "./en.json";
import zh from "./zh-CN.json";

type Language = "en" | "zh-CN";
type Catalog = Record<keyof typeof en, string>;

// Escape literal braces in command examples before the library parses them.
const literals = { "\0": "\0", l: "{", r: "}", v: "" } as const;

function createMessages(locale: Language, catalog: Catalog) {
	const templates = Object.fromEntries(
		Object.entries(catalog).map(([key, text]) => [
			key,
			text.replace(/\{\{([a-zA-Z]\w*)\}\}|[{}\0]/g, (token, name) => {
				if (name) return `{${name}}`;
				if (token === "{") return "\0l";
				if (token === "}") return "\0r";
				return "\0\0";
			}),
		]),
	) as Catalog;
	return i18nObject(locale, templates);
}

// Installed plugins can bundle their own copy of this package.
const scope = Symbol.for("@boathook/i18n/language");
const shared = globalThis as typeof globalThis & {
	[scope]?: AsyncLocalStorage<Language>;
};
shared[scope] ??= new AsyncLocalStorage<Language>();
const language = shared[scope];
const messages = {
	en: createMessages("en", en),
	"zh-CN": createMessages("zh-CN", zh),
};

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
	// The library trims interpolated values. Pad them until rendering is done.
	const params = Object.fromEntries(
		Object.entries(values ?? {}).map(([name, value]) => [
			name,
			`\0v${String(value).replaceAll("\0", "\0\0")}\0v`,
		]),
	);
	return messages[getLanguage()]
		[key](params)
		.replace(
			/\0([\0lrv])/g,
			(_, code: keyof typeof literals) => literals[code],
		);
}
