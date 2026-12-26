import { t } from "@boathook/i18n";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Dialog,
	type Page,
} from "playwright";
import { rollbackSignal, waitForResult } from "../runtime/timeout.ts";
import { borrowSocket, registerSocketRoute } from "./websocket-route.ts";

// Patchright's in-process and shared-browser transports use these same
// dispatchers. Keep the version-specific interface here. Each invocation has
// its own object table and its own message IDs. There is no listening port.
export type WireMessage = {
	id?: number;
	guid: string;
	method: string;
	params?: {
		runBeforeUnload?: boolean;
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
	_dispatcherByGuid: Map<string, Dispatcher>;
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
// Only the in-process client can expose the server behind an existing Page.
function hasLocalConnection(
	owner: object,
): owner is { _connection: LocalConnection } {
	if (!("_connection" in owner)) return false;
	const connection = owner._connection;
	return (
		typeof connection === "object" &&
		connection !== null &&
		typeof connection.constructor === "function" &&
		"toImpl" in connection &&
		typeof connection.toImpl === "function" &&
		"getObjectWithKnownName" in connection &&
		typeof connection.getObjectWithKnownName === "function"
	);
}

function localConnection(owner: object) {
	if (!hasLocalConnection(owner))
		throw new Error(t("commands.run.incompatibleDriver"));
	return owner._connection;
}

export function openScriptChannel(
	page: Page,
	send: (message: unknown) => void,
	managed: {
		newPage(): Promise<Page>;
		close(page: Page): Promise<void>;
		answer(dialog: Dialog, accept: boolean, text?: string): Promise<void>;
	},
) {
	const { DispatcherConnection, RootDispatcher, PlaywrightDispatcher } =
		require("playwright-core/lib/coreBundle").server as {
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
	const host = localConnection(page);
	const impl = host.toImpl(page);
	const browser = impl.attribution.browser;
	const connection = new DispatcherConnection();
	const root = new RootDispatcher(connection);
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
			for (const dispatcher of connection._dispatcherByGuid.values()) {
				if (dispatcher._type === "Route" && !dispatcher._handled)
					void dispatcher._object.abort("aborted").catch(() => {});
			}
			root._dispose();
		}
	}
	try {
		new PlaywrightDispatcher(root, browser.attribution.playwright, {
			preLaunchedBrowser: browser,
			sharedBrowser: true,
			denyLaunch: true,
		});
	} catch (error) {
		// No worker calls can have reached a partially initialized channel.
		connection.onmessage = () => {};
		root._dispose();
		throw error;
	}
	return {
		guid: impl.guid,
		dispose,
		async dispatch(message: WireMessage) {
			if (!open) return;
			const { guid, method, id, params } = message;
			const type = connection._dispatcherByGuid.get(guid)?._type;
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
				const scope = connection._dispatcherByGuid.get(guid);
				const target = host.getObjectWithKnownName(guid) as
					| Page
					| BrowserContext
					| undefined;
				if (!scope || !target)
					throw new Error(t("commands.run.pageUnavailable"));
				const { deserializeURLMatch } =
					require("playwright-core/lib/coreBundle").iso;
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
			if (type === "Page" && method === "close") {
				if (params?.runBeforeUnload)
					throw new Error(
						t("browser.operations.managedPagesCloseWithoutBeforeunloadPrompt"),
					);
				const target = host.getObjectWithKnownName(guid) as Page | undefined;
				if (target) await managed.close(target);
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
	const local = localConnection(chromium);
	const client = new local.constructor();
	client.onmessage = send;
	return {
		receive: (data: unknown) => client.dispatch(data),
		page(guid: string) {
			const api = client.getObjectWithKnownName("Playwright") as {
				_preLaunchedBrowser(): Browser;
			};
			api._preLaunchedBrowser();
			const page = client.getObjectWithKnownName(guid) as Page | undefined;
			if (!page) throw new Error(t("commands.run.pageUnavailable"));
			// Only the daemon auto-answers unclaimed dialogs.
			page.context().on("dialog", () => {});
			return page;
		},
	};
}
