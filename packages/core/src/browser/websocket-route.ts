import type { BrowserContext, Page, WebSocketRoute } from "playwright";
import type { SocketWrite } from "./handler.ts";
import type { Rule } from "./interception.ts";
import {
	assertDriver,
	dispatcherIndex,
	localConnection,
} from "./patchright.ts";
import type {
	Direction,
	SocketHistory,
	SocketPayload,
} from "./socket-history.ts";
import { openSocket } from "./socket-page.ts";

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
	assertDriver(
		Array.isArray(driver._webSocketRoutes) &&
			typeof driver._updateWebSocketInterceptionPatterns === "function",
	);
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
		evaluateExpression(progress: unknown, expression: string): Promise<unknown>;
	};
	connect(params: unknown, progress: unknown): Promise<void>;
	ensureOpened(params: unknown, progress: unknown): Promise<void>;
};
// Use the host connection, even when a script borrows this socket.
// Mark the native connect call without changing the application URL or protocols.
function socketDispatcher(ws: WebSocketRoute) {
	const connection = localConnection(ws);
	const guid = (ws as WebSocketRoute & { _guid: string })._guid;
	const dispatcher = dispatcherIndex(connection.toImpl(connection)).get(guid) as
		| Dispatcher
		| undefined;
	assertDriver(
		dispatcher?._id &&
			typeof dispatcher._frame?.evaluateExpression === "function" &&
			typeof dispatcher._dispose === "function" &&
			typeof dispatcher._disposed === "boolean",
	);
	return dispatcher;
}
function prepareSocket(
	ws: WebSocketRoute,
	marker: string | undefined,
	timeout: number,
	ready: (ok: boolean) => void,
) {
	const dispatcher = socketDispatcher(ws);
	const method = marker ? "connect" : "ensureOpened";
	assertDriver(typeof dispatcher[method] === "function");
	const args = JSON.stringify([dispatcher._id, !!marker, timeout]);
	const expression = `(function ${marker ?? ""}(){return (${openSocket.toString()})(...${args})})()`;
	// For a mock the driver calls ensureOpened after the route callback returns.
	dispatcher[method] = async (_, progress) => {
		const opened = await dispatcher._frame
			.evaluateExpression(progress, expression)
			.catch(() => false);
		ready(opened === true);
	};
}

// Public WebSocketRoute.send() discards the delivery promise. Await the same
// driver channel before issuing the next write or closing the native socket.
function deliver(
	ws: WebSocketRoute,
	{ direction, payload }: SocketWrite,
	timeout: number,
) {
	const channel = (
		ws as WebSocketRoute & {
			_channel: Record<
				"sendToServer" | "sendToPage",
				(
					params: { message: string; isBase64: boolean },
					options: { timeout: number },
				) => Promise<void>
			>;
		}
	)._channel;
	const isBase64 = typeof payload !== "string";
	const message = isBase64 ? Buffer.from(payload).toString("base64") : payload;
	const send = channel?.[direction === "sent" ? "sendToServer" : "sendToPage"];
	assertDriver(typeof send === "function");
	return send.call(channel, { message, isBase64 }, { timeout });
}
// A short-lived run-code channel must never own the binding captured by the
// document's WebSocket constructor. Only transfer its matching connections.
export async function borrowSocket(
	ws: WebSocketRoute,
	scope: object,
	until: Promise<void>,
) {
	const host = socketDispatcher(ws);
	const server = (ws as WebSocketRoute & { _server: WebSocketRoute })._server;
	try {
		assertDriver(
			typeof server?.close === "function" &&
				typeof host.constructor === "function",
		);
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
		try {
			await Promise.all([ws.close(), server?.close?.()]);
		} finally {
			if (!host._disposed) host._dispose();
		}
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
		rule.options.passthrough ? "proxy" : handler ? "handler" : "blocked",
		rule.id,
	);
	const key = entry.id;
	rule.begin(key);
	let server: WebSocketRoute | undefined;
	let upstream: ReturnType<SocketHistory["proxy"]> | undefined;
	let closed = false;
	let draining = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const opening = Promise.withResolvers<void>();
	let settled = false;
	let queue = opening.promise;
	let buffered = 0;
	let pending = 0;
	function settle(
		outcome: "aborted" | "failed" | "mocked" | "fetched",
		error?: string,
	) {
		if (settled) return;
		settled = true;
		if (!draining) clearTimeout(timer);
		rule.finish(outcome, key, error);
		opening.resolve();
	}
	function close(error?: string, code?: number, reason?: string) {
		if (closed) return;
		closed = true;
		clearTimeout(timer);
		if (!settled) {
			if (error === "ABORTED") settle("aborted");
			else settle("failed", error ?? "CLOSED");
		} else if (error) rule.fail(error, key);
		upstream?.dispose();
		rule.sockets.delete(key);
		handler?.forget(key);
		history.finish(entry, error, code ?? entry.socket.closeCode);
		const options =
			code === 1000 || (code && code >= 3000 && code <= 4999)
				? { code, reason }
				: {};
		void Promise.all([server?.close(options), ws.close(options)])
			.then(() => {
				const driver = socketDispatcher(ws);
				if (!driver._disposed) driver._dispose();
			})
			.catch(() => {});
	}
	function drain(code?: number, reason?: string) {
		if (closed || draining) return;
		if (code === 1006) {
			close(settled ? "WEBSOCKET_ERROR" : "HANDSHAKE_FAILED", code);
			return;
		}
		draining = true;
		clearTimeout(timer);
		timer = setTimeout(() => close("TIMEOUT"), timeout);
		void queue.then(() => close(undefined, code, reason));
	}
	function enqueue(
		direction: Direction,
		payload: SocketPayload,
		task: () => Promise<void>,
	) {
		if (closed || draining) return;
		const bytes = Buffer.byteLength(payload);
		buffered += bytes;
		pending++;
		if (pending > 1000 || buffered > 4 * 1024 * 1024) {
			rule.messages.failed++;
			history.append(entry, direction, payload, "failed");
			close("SOCKET_BACKLOG");
			return;
		}
		queue = queue.then(async () => {
			buffered -= bytes;
			pending--;
			if (closed) return;
			try {
				await task();
			} catch (error) {
				if (closed) return;
				rule.messages.failed++;
				history.append(entry, direction, payload, "failed");
				close(typeof error === "string" ? error : "DELIVERY_FAILED");
			}
		});
	}
	async function write(output: SocketWrite, original?: SocketPayload) {
		const { direction, payload } = output;
		if (closed || (direction === "sent" && !server)) throw "CLOSED";
		await deliver(ws, output, timeout);
		if (closed) return;
		const action =
			original === undefined
				? "injected"
				: same(payload, original)
					? "forwarded"
					: "modified";
		history.append(
			entry,
			direction,
			payload,
			action,
			action === "forwarded" ? undefined : "handler",
		);
	}
	function inject(output: SocketWrite) {
		enqueue(output.direction, output.payload, () => write(output));
	}
	rule.sockets.set(key, { close, inject });
	ws.onClose(drain);
	const receive = (direction: Direction) => (payload: SocketPayload) => {
		enqueue(direction, payload, async () => {
			if (!handler) return write({ direction, payload }, payload);
			const result = await handler.call(
				{ kind: "message", key, direction, payload },
				timeout,
			);
			if (closed) return;
			if (result.kind !== "socket") throw "INVALID_RESPONSE";
			if (result.handled) rule.messages.handled++;
			// Replies in the opposite direction can precede the forwarded message.
			const forwarded = result.writes.find(
				(out) => out.direction === direction,
			);
			if (!forwarded) {
				const handled = direction === "sent" && !server && result.handled;
				history.append(
					entry,
					direction,
					payload,
					handled ? "handled" : "dropped",
				);
				if (!handled) rule.messages.dropped++;
			}
			for (const output of result.writes)
				await write(output, output === forwarded ? payload : undefined);
		});
	};
	try {
		if (rule.removed) throw "REMOVED";
		if (!handler && !rule.options.passthrough) {
			close("ABORTED");
			return;
		}
		const result = handler
			? await handler.call(
					{ kind: "open", key, url: ws.url(), protocols: ws.protocols() },
					timeout,
				)
			: { kind: "socket" as const, proxy: true, writes: [] };
		if (closed || rule.removed) throw "CLOSED";
		if (result.kind !== "socket") throw "INVALID_RESPONSE";
		ws.onMessage(receive("sent"));
		if (result.proxy) upstream = history.proxy(entry, receive("received"));
		timer = setTimeout(() => close("TIMEOUT"), timeout);
		prepareSocket(ws, upstream?.token, timeout, (ok) => {
			if (closed) return;
			if (!ok) {
				close("HANDSHAKE_FAILED");
				return;
			}
			entry.socket.state = "open";
			settle(result.proxy ? "fetched" : "mocked");
		});
		if (upstream) {
			server = ws.connectToServer();
			server.onMessage(upstream.fromDriver);
			server.onClose(drain);
		}
		for (const output of result.writes) inject(output);
	} catch (error) {
		close(typeof error === "string" ? error : "HANDLER_THROWN");
	}
}
