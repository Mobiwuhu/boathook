import { t } from "@boathook/i18n";
import type { BrowserContext, Page } from "playwright";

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

// Patchright 1.66 keeps the pointer on the server Page, shared by locator,
// script and direct mouse calls. The client Mouse has no position getter.
export function mousePosition(page: Page) {
	const impl = localConnection(page).toImpl(page) as {
		mouse?: { _currentPoint?(): { x: number; y: number } };
	};
	assertDriver(typeof impl?.mouse?._currentPoint === "function");
	const point = impl.mouse._currentPoint();
	assertDriver(Number.isFinite(point?.x) && Number.isFinite(point?.y));
	return point;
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
