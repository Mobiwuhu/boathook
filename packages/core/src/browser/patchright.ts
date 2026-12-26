import { t } from "@boathook/i18n";
import type { BrowserContext } from "playwright";

// Load only when a script or interception needs this private entry point.
export function coreBundle(): {
	server: unknown;
	iso: {
		resolveGlobToRegexPattern(
			base: string | undefined,
			pattern: string,
		): string;
		deserializeURLMatch(
			pattern: unknown,
		): Parameters<BrowserContext["routeWebSocket"]>[0];
	};
} {
	return require("playwright-core/lib/coreBundle");
}

export function assertDriver(condition: unknown): asserts condition {
	if (!condition) throw new Error(t("commands.run.incompatibleDriver"));
}

// Only in-process clients can map an existing resource to its server object.
export function localConnection(owner: object) {
	const connection = (
		owner as { _connection?: { toImpl(value: object): unknown } }
	)._connection;
	assertDriver(typeof connection?.toImpl === "function");
	return connection;
}

// Each connection owns a live table. The same GUID can exist in multiple tables.
export function dispatcherIndex(
	connection: unknown,
): ReadonlyMap<string, unknown> {
	const index = (connection as { _dispatcherByGuid?: unknown } | undefined)
		?._dispatcherByGuid;
	assertDriver(index instanceof Map);
	return index;
}
