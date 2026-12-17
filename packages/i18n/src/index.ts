import { AsyncLocalStorage } from "node:async_hooks";
import rosetta from "rosetta";
import en from "./en.json";
import zh from "./zh-CN.json";

type Language = "en" | "zh-CN";

// Installed plugins can bundle their own copy of this package.
const scope = Symbol.for("@boathook/i18n/language");
const shared = globalThis as typeof globalThis & {
	[scope]?: AsyncLocalStorage<Language>;
};
shared[scope] ??= new AsyncLocalStorage<Language>();
const language = shared[scope];
const messages = rosetta({
	en,
	"zh-CN": zh satisfies Record<keyof typeof en, string>,
});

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
	const params =
		values &&
		Object.fromEntries(
			Object.entries(values).map(([name, value]) => [name, String(value)]),
		);
	return messages.t([key], params, getLanguage());
}
