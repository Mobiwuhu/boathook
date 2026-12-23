import { t } from "@boathook/i18n";
import { type Browser, chromium, type Dialog, type Page } from "playwright";

// Patchright's in-process and shared-browser transports use these same
// dispatchers. Keep the version-specific interface here. Each invocation has
// its own object table and its own message IDs. There is no listening port.
export type WireMessage = {
	id?: number;
	guid: string;
	method: string;
	params?: { runBeforeUnload?: boolean; promptText?: string };
};
type Dispatcher = {
	_type: string;
	_handled?: boolean;
	continue(params: { isFallback: boolean }): Promise<void>;
};
type ServerConnection = {
	onmessage: (message: unknown) => void;
	dispatch(message: WireMessage): Promise<void>;
	_dispatcherByGuid: Map<string, Dispatcher>;
};
type Root = { _dispose(): void };
type DriverObjects = { getObjectWithKnownName(guid: string): unknown };
type Client = DriverObjects & {
	onmessage: (message: WireMessage) => void;
	dispatch(message: unknown): void;
};
type LocalConnection = DriverObjects & {
	constructor: new (platform: unknown) => Client;
	_platform: unknown;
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
		"_platform" in connection &&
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
		require("playwright-core/lib/server") as {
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
	connection.onmessage = send;
	function dispose() {
		if (!open) return;
		open = false;
		connection.onmessage = () => {};
		// A request already handed to a route callback has no client left to answer it.
		for (const dispatcher of connection._dispatcherByGuid.values()) {
			if (dispatcher._type === "Route" && !dispatcher._handled)
				void dispatcher.continue({ isFallback: true }).catch(() => {});
		}
		root._dispose();
	}
	try {
		new PlaywrightDispatcher(root, browser.attribution.playwright, {
			preLaunchedBrowser: browser,
			sharedBrowser: true,
			denyLaunch: true,
		});
	} catch (error) {
		dispose();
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
	const client = new local.constructor(local._platform);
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
