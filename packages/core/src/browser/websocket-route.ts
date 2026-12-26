import { t } from "@boathook/i18n";
import type { BrowserContext, Page, WebSocketRoute } from "playwright";
import type { SocketWrite } from "./handler.ts";
import type { Rule } from "./interception.ts";
import type {
	Direction,
	SocketHistory,
	SocketPayload,
} from "./socket-history.ts";

type RouteTarget = Page | BrowserContext;
type SocketHandler = (ws: WebSocketRoute) => Promise<void>;
type SocketPattern = Parameters<BrowserContext["routeWebSocket"]>[0];
// Patchright 1.66 keeps one binding per context, and has no unrouteWebSocket.
// Keep the binding alive, remove only our callback, and publish remaining patterns.
export async function registerSocketRoute(
	target: RouteTarget,
	pattern: SocketPattern,
	handler: SocketHandler,
) {
	const driver = target as RouteTarget & {
		_webSocketRoutes: { handler: SocketHandler }[];
		_updateWebSocketInterceptionPatterns(): Promise<void>;
	};
	if (
		!Array.isArray(driver._webSocketRoutes) ||
		!driver._updateWebSocketInterceptionPatterns
	)
		throw new Error(t("commands.run.incompatibleDriver"));
	const detach = async () => {
		const at = driver._webSocketRoutes.findIndex(
			(route) => route.handler === handler,
		);
		if (at === -1) return;
		driver._webSocketRoutes.splice(at, 1);
		await driver._updateWebSocketInterceptionPatterns();
	};
	try {
		await target.routeWebSocket(pattern, handler);
	} catch (error) {
		await detach().catch(() => {});
		throw error;
	}
	return detach;
}

type Dispatcher = {
	constructor: new (
		scope: object,
		id: string,
		url: string,
		protocols: string[],
		frame: unknown,
	) => unknown;
	_dispose(): void;
	_disposed: boolean;
	_id: string;
	_frame: {
		evaluateExpression(progress: unknown, expression: string): Promise<void>;
	};
	connect(params: unknown, progress: unknown): Promise<void>;
};
// The in-process transport exposes the same dispatcher table as script-channel.
// Only mark the connect call, without changing the application URL or protocols.
function socketDispatcher(ws: WebSocketRoute) {
	const owner = ws as WebSocketRoute & {
		_guid: string;
		_connection: {
			toImpl(input: unknown): { _dispatcherByGuid: Map<string, Dispatcher> };
		};
	};
	const connection = owner._connection;
	const dispatcher = connection
		?.toImpl(connection)
		?._dispatcherByGuid.get(owner._guid);
	if (!dispatcher?._id || !dispatcher._frame?.evaluateExpression)
		throw new Error(t("commands.run.incompatibleDriver"));
	return dispatcher;
}
function connect(ws: WebSocketRoute, marker: string) {
	const dispatcher = socketDispatcher(ws);
	const command = JSON.stringify({ id: dispatcher._id, type: "connect" });
	dispatcher.connect = (_, progress) =>
		dispatcher._frame.evaluateExpression(
			progress,
			"(function " +
				marker +
				"(){globalThis.__pwWebSocketDispatch(" +
				command +
				")})()",
		);
	return ws.connectToServer();
}
// A short-lived run-code channel must never own the binding captured by the
// document's WebSocket constructor. Only transfer its matching connections.
export async function borrowSocket(
	ws: WebSocketRoute,
	scope: object,
	until: Promise<void>,
) {
	const host = socketDispatcher(ws);
	try {
		// Patchright routes messages to the newest dispatcher for this socket id.
		new host.constructor(
			scope,
			host._id,
			ws.url(),
			ws.protocols(),
			host._frame,
		);
		await until;
	} finally {
		await Promise.all([
			ws.close(),
			(ws as WebSocketRoute & { _server: WebSocketRoute })._server.close(),
		]);
		if (!host._disposed) host._dispose();
	}
}
function same(a: SocketPayload, b: SocketPayload) {
	return typeof a === "string" || typeof b === "string"
		? a === b
		: Buffer.from(a).equals(b);
}

export async function serveSocket(
	ws: WebSocketRoute,
	rule: Rule,
	history: SocketHistory,
	timeout: number,
) {
	const { handler } = rule;
	const entry = history.open(
		ws.url(),
		handler ? "handler" : "blocked",
		rule.id,
	);
	const key = entry.id;
	rule.begin(key);
	let server: WebSocketRoute | undefined;
	let upstream: ReturnType<SocketHistory["proxy"]> | undefined;
	let closed = false;
	let queue = Promise.resolve();
	let buffered = 0;
	let pending = 0;
	function close(error?: string, code?: number) {
		if (closed) return;
		closed = true;
		upstream?.dispose();
		rule.sockets.delete(key);
		handler?.forget(key);
		history.finish(entry, error, code ?? entry.socket.closeCode);
		// Invalid wire close codes cannot be forwarded by a browser WebSocket.
		const options =
			code === 1000 || (code && code >= 3000 && code <= 4999) ? { code } : {};
		void Promise.all([server?.close(options), ws.close(options)])
			.then(() => {
				// Patchright otherwise retains closed route dispatchers until the page closes.
				const driver = socketDispatcher(ws);
				if (!driver._disposed) driver._dispose();
			})
			.catch(() => {});
	}
	rule.sockets.set(key, {
		close,
		inject: (output) => {
			try {
				inject(output);
			} catch {
				rule.fail("DELIVERY_FAILED", key);
				close("DELIVERY_FAILED");
			}
		},
	});
	ws.onClose((code) => close(undefined, code));
	function write({ direction, payload }: SocketWrite) {
		const destination = direction === "sent" ? server : ws;
		if (!destination || closed) throw "CLOSED";
		destination.send(
			typeof payload === "string" ? payload : Buffer.from(payload),
		);
	}
	function inject(output: SocketWrite) {
		write(output);
		history.append(
			entry,
			output.direction,
			output.payload,
			"injected",
			"handler",
		);
	}
	const receive = (direction: Direction) => (payload: SocketPayload) => {
		if (!handler || closed) return;
		const bytes = Buffer.byteLength(payload);
		buffered += bytes;
		pending++;
		if (pending > 1000 || buffered > 4 * 1024 * 1024) {
			rule.messages.failed++;
			rule.fail("SOCKET_BACKLOG", key);
			history.append(entry, direction, payload, "failed");
			close("SOCKET_BACKLOG");
			return;
		}
		// Preserve message order within this connection, without blocking any other socket.
		queue = queue.then(async () => {
			buffered -= bytes;
			pending--;
			if (closed) return;
			try {
				const result = await handler.call(
					{ kind: "message", key, direction, payload },
					timeout,
				);
				if (closed) return;
				if (result.kind !== "socket") throw "INVALID_RESPONSE";
				if (result.handled) rule.messages.handled++;
				const [out, ...rest] = result.writes;
				if (out?.direction === direction) {
					write(out);
					const changed = !same(out.payload, payload);
					history.append(
						entry,
						direction,
						out.payload,
						changed ? "modified" : "forwarded",
						changed ? "handler" : undefined,
					);
				} else {
					const handled = direction === "sent" && !server && result.handled;
					history.append(
						entry,
						direction,
						payload,
						handled ? "handled" : "dropped",
					);
					if (!handled) rule.messages.dropped++;
					if (out) inject(out);
				}
				for (const output of rest) inject(output);
			} catch (error) {
				const code = typeof error === "string" ? error : "DELIVERY_FAILED";
				rule.messages.failed++;
				rule.fail(code, key);
				history.append(entry, direction, payload, "failed");
				close(code);
			}
		});
	};
	try {
		if (rule.removed) throw "REMOVED";
		if (!handler) {
			close("ABORTED");
			rule.finish("aborted", key);
			return;
		}
		const result = await handler.call(
			{ kind: "open", key, url: ws.url(), protocols: ws.protocols() },
			timeout,
		);
		if (closed || rule.removed) throw "CLOSED";
		if (result.kind !== "socket") throw "INVALID_RESPONSE";
		ws.onMessage(receive("sent"));
		if (result.proxy) {
			upstream = history.proxy(entry, receive("received"));
			server = connect(ws, upstream.token);
			server.onMessage(upstream.fromDriver);
			server.onClose((code) => {
				void queue.then(() =>
					close(code === 1006 ? "WEBSOCKET_ERROR" : undefined, code),
				);
			});
		} else entry.socket.state = "open";
		for (const output of result.writes) inject(output);
		rule.finish(server ? "fetched" : "mocked", key);
	} catch (error) {
		const code = typeof error === "string" ? error : "HANDLER_THROWN";
		close(code);
		rule.finish("failed", key, code);
	}
}
