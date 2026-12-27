import { t } from "@boathook/i18n";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Dialog,
	type Page,
} from "playwright";
import { rollbackSignal, waitForResult } from "../runtime/timeout.ts";
import {
	assertDriver,
	coreBundle,
	dispatcherIndex,
	localConnection,
} from "./patchright.ts";
import { borrowSocket, registerSocketRoute } from "./websocket-route.ts";

// Patchright's in-process and shared-browser transports use these same
// dispatchers. Keep the version-specific interface here. Each invocation has
// its own object table and its own message IDs. There is no listening port.
export type WireMessage = {
	id?: number;
	guid: string;
	method: string;
	params?: {
		reason?: string;
		promptText?: string;
		patterns?: unknown[];
	};
};
type Dispatcher = {
	_type: string;
	_handled?: boolean;
	_object: { abort(errorCode: string): Promise<void> };
};
type ServerConnection = {
	onmessage: (message: unknown) => void;
	dispatch(message: WireMessage): Promise<void>;
};
type Root = {
	stopPendingOperations(error: Error): Promise<void>;
	_dispose(): void;
};
type DriverObjects = { getObjectWithKnownName(guid: string): unknown };
type Client = DriverObjects & {
	onmessage: (message: WireMessage) => void;
	dispatch(message: unknown): void;
};
type LocalConnection = DriverObjects & {
	constructor: new () => Client;
	toImpl(page: Page): {
		guid: string;
		attribution: { browser: { attribution: { playwright: unknown } } };
	};
};
function scriptHost(owner: object) {
	const host = localConnection(owner) as LocalConnection;
	assertDriver(
		typeof host.getObjectWithKnownName === "function" &&
			typeof host.constructor === "function",
	);
	return host;
}

export function openScriptChannel(
	page: Page,
	send: (message: unknown) => void,
	managed: {
		newPage(): Promise<Page>;
		close(page: Page, options: Parameters<Page["close"]>[0]): Promise<void>;
		answer(dialog: Dialog, accept: boolean, text?: string): Promise<void>;
	},
) {
	const server = coreBundle().server as {
		DispatcherConnection: new () => ServerConnection;
		RootDispatcher: new (connection: ServerConnection) => Root;
		PlaywrightDispatcher: new (
			root: Root,
			playwright: unknown,
			options: {
				preLaunchedBrowser: unknown;
				sharedBrowser: boolean;
				denyLaunch: boolean;
			},
		) => unknown;
	};
	assertDriver(
		typeof server?.DispatcherConnection === "function" &&
			typeof server.RootDispatcher === "function" &&
			typeof server.PlaywrightDispatcher === "function",
	);
	const host = scriptHost(page);
	const impl = host.toImpl(page);
	const browser = impl?.attribution?.browser;
	assertDriver(impl?.guid && browser?.attribution?.playwright);
	const connection = new server.DispatcherConnection();
	const dispatchers = dispatcherIndex(connection) as ReadonlyMap<
		string,
		Dispatcher
	>;
	assertDriver(typeof connection.dispatch === "function");
	const root = new server.RootDispatcher(connection);
	let open = true;
	const lifetime = Promise.withResolvers<void>();
	const temporaryRoutes = new Map<string, Array<() => Promise<void>>>();
	function unroute(guid: string) {
		for (const remove of temporaryRoutes.get(guid) ?? [])
			void remove().catch(() => {});
		temporaryRoutes.delete(guid);
	}
	connection.onmessage = send;
	async function dispose() {
		if (!open) return;
		open = false;
		connection.onmessage = () => {};
		for (const guid of temporaryRoutes.keys()) unroute(guid);
		lifetime.resolve();
		// As in Patchright's disconnect path, stop locator retries while the
		// root still owns its dispatchers. Abort is synchronous for every call,
		// but an operation already sent to Chrome may never finish settling.
		const cleanup = rollbackSignal();
		try {
			await waitForResult(
				cleanup,
				root.stopPendingOperations(new Error("SCRIPT_CHANNEL_CLOSED")),
			);
		} catch (error) {
			if (!cleanup.aborted) throw error;
		} finally {
			// Include routes that arrived during cleanup. Disposal alone would
			// forward unanswered requests to the next handler.
			let safeToDispose = true;
			for (const dispatcher of dispatchers.values()) {
				if (dispatcher?._type !== "Route" || dispatcher._handled === true)
					continue;
				if (
					dispatcher._handled !== false ||
					typeof dispatcher._object?.abort !== "function"
				) {
					// Keep scanning. Releasing an undecidable route can forward a POST.
					safeToDispose = false;
					continue;
				}
				void dispatcher._object.abort("aborted").catch(() => {});
			}
			assertDriver(safeToDispose);
			root._dispose();
		}
	}
	try {
		assertDriver(
			typeof root.stopPendingOperations === "function" &&
				typeof root._dispose === "function",
		);
		new server.PlaywrightDispatcher(root, browser.attribution.playwright, {
			preLaunchedBrowser: browser,
			sharedBrowser: true,
			denyLaunch: true,
		});
		assertDriver(dispatchers.get(impl.guid)?._type === "Page");
	} catch (error) {
		// No worker calls can have reached a partially initialized channel.
		connection.onmessage = () => {};
		if (typeof root._dispose === "function") root._dispose();
		throw error;
	}
	return {
		guid: impl.guid,
		dispose,
		async dispatch(message: WireMessage) {
			if (!open) return;
			const { guid, method, id, params } = message;
			if (method === "__abort__" || method === "__waitInfo__")
				return connection.dispatch(message);
			const scope = dispatchers.get(guid);
			// A closed target is handled by the driver. A corrupted entry must not
			// bypass managed page or session checks.
			if (scope === undefined && !dispatchers.has(guid))
				return connection.dispatch(message);
			assertDriver(typeof scope?._type === "string" && scope._type);
			const type = scope._type;
			// Preserve session ownership and the daemon's tab and dialog lifecycle.
			if (
				type === "Browser" ||
				(type === "BrowserContext" && method === "close")
			)
				throw new Error(t("browser.operations.useSessionStopCloseSessionS"));
			if (
				(type === "BrowserContext" || type === "Page") &&
				method === "setWebSocketInterceptionPatterns"
			) {
				const target = host.getObjectWithKnownName(guid) as
					| Page
					| BrowserContext
					| undefined;
				if (!target) throw new Error(t("commands.run.pageUnavailable"));
				const deserializeURLMatch = coreBundle().iso?.deserializeURLMatch;
				assertDriver(typeof deserializeURLMatch === "function");
				const routes: Array<() => Promise<void>> = [];
				try {
					for (const pattern of params?.patterns ?? []) {
						const remove = await registerSocketRoute(
							target,
							deserializeURLMatch(pattern),
							(ws) =>
								open
									? borrowSocket(ws, scope, lifetime.promise).catch(() =>
											ws.close(),
										)
									: ws.close(),
						);
						routes.push(remove);
						if (!open) return;
					}
					unroute(guid);
					temporaryRoutes.set(guid, routes);
					send({ id });
				} finally {
					if (temporaryRoutes.get(guid) !== routes)
						for (const remove of routes) void remove().catch(() => {});
				}
				return;
			}
			if (type === "BrowserContext" && method === "newPage") {
				// The existing Page event publishes the object to the client. Only
				// resolve newPage() once tab registration and plugin preparation finish.
				const target = await managed.newPage();
				if (open)
					send({ id, result: { page: { guid: host.toImpl(target).guid } } });
				return;
			}
			// Patchright sends a separate method for close({ runBeforeUnload: true }).
			if (
				type === "Page" &&
				(method === "close" || method === "runBeforeUnload")
			) {
				const target = host.getObjectWithKnownName(guid) as Page | undefined;
				if (target)
					await managed.close(
						target,
						method === "runBeforeUnload"
							? { runBeforeUnload: true }
							: { reason: params?.reason },
					);
				if (open) send({ id });
				return;
			}
			if (type === "Dialog" && (method === "accept" || method === "dismiss")) {
				// Patchright delivers the in-process event on the next turn.
				if (!host.getObjectWithKnownName(guid))
					await new Promise<void>((resolve) => setImmediate(resolve));
				if (!open) return;
				const dialog = host.getObjectWithKnownName(guid) as Dialog | undefined;
				if (dialog)
					await managed.answer(dialog, method === "accept", params?.promptText);
				if (open) send({ id });
				return;
			}
			await connection.dispatch(message);
		},
	};
}

export function scriptClient(send: (message: WireMessage) => void) {
	const local = scriptHost(chromium);
	const client = new local.constructor();
	assertDriver(
		typeof client.dispatch === "function" &&
			typeof client.getObjectWithKnownName === "function",
	);
	client.onmessage = send;
	return {
		receive: (data: unknown) => client.dispatch(data),
		page(guid: string) {
			const api = client.getObjectWithKnownName("Playwright") as {
				_preLaunchedBrowser(): Browser;
			};
			assertDriver(typeof api?._preLaunchedBrowser === "function");
			api._preLaunchedBrowser();
			const page = client.getObjectWithKnownName(guid) as Page | undefined;
			if (!page) throw new Error(t("commands.run.pageUnavailable"));
			// Only the daemon auto-answers unclaimed dialogs.
			page.context().on("dialog", () => {});
			return page;
		},
	};
}
