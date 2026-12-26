import type { CDPSession } from "playwright";
import type { RequestDetail } from "./page-diagnostics.ts";
import type { ContentMode, Header } from "./response-content.ts";

export type Direction = "sent" | "received";
export type SocketPayload = string | Uint8Array;
export type SocketAction =
	| "forwarded"
	| "modified"
	| "injected"
	| "handled"
	| "dropped"
	| "failed";
export type SocketInfo = {
	source: "wire" | "handler" | "blocked" | "proxy";
	ruleId?: string;
	state: "connecting" | "open" | "closed" | "failed";
	sent: number;
	received: number;
	evicted: number;
	truncated: number;
	unavailable: number;
	observed: number;
	dropped: number;
	closeCode?: number;
};
export type SocketRecord = RequestDetail & { socket: SocketInfo };
type Frame = {
	id: string;
	seq: number;
	timestamp: number;
	direction: Direction;
	type: "text" | "binary";
	bytes: number | null;
	unavailable?: boolean;
	source: "page" | "server" | "handler";
	action: SocketAction;
	ruleId?: string;
	truncated: boolean;
	content?: string;
	encoding?: "base64";
};
// A single tab budget, including idle, closed and routed sockets. Never retain a partial binary payload.
const MAX_FRAMES = 1000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAYLOAD = 1024 * 1024;
const emptyCounts = {
	sent: 0,
	received: 0,
	evicted: 0,
	truncated: 0,
	unavailable: 0,
	observed: 0,
	dropped: 0,
};

type EventID = { requestId: string };
type DataEvent = EventID & {
	response: { opcode: number; payloadData: string };
};
const headers = (value: Record<string, string>): Header[] =>
	Object.entries(value).map(([name, value]) => ({ name, value }));

export class SocketHistory {
	private readonly wire = new Map<string, SocketRecord>();
	private readonly frames = new Map<Frame, SocketRecord>();
	private readonly tracked = new Set<SocketRecord>();
	// CDP preserves wire order even when Patchright converts a Blob after a later
	// text message. Clearing diagnostic history must not stop an active proxy.
	private readonly proxies = new Map<
		string,
		{ entry: SocketRecord; bind: (id: string) => void }
	>();
	private readonly feeds = new Map<string, (payload: SocketPayload) => void>();
	proxy(entry: SocketRecord, receive: (payload: SocketPayload) => void) {
		const token = `boathookSocket${crypto.randomUUID().replaceAll("-", "")}`;
		let wireId: string | undefined;
		this.proxies.set(token, {
			entry,
			bind: (id) => {
				wireId = id;
				this.feeds.set(id, receive);
			},
		});
		entry.socket.source = "proxy";
		return {
			token,
			// A frame outside the observed CDP session still has its driver callback.
			fromDriver: (data: SocketPayload) => {
				if (wireId === undefined) receive(data);
			},
			dispose: () => {
				this.proxies.delete(token);
				if (wireId !== undefined) this.feeds.delete(wireId);
			},
		};
	}
	private bytes = 0;
	constructor(
		private readonly register: (url: string, info: SocketInfo) => SocketRecord,
	) {}
	open(url: string, source: SocketInfo["source"], ruleId?: string) {
		const entry = this.register(url, {
			source,
			ruleId,
			state: "connecting",
			...emptyCounts,
		});
		this.tracked.add(entry);
		return entry;
	}
	finish(entry: SocketRecord, failure?: string, closeCode?: number) {
		entry.durationMs = Date.now() - entry.timestamp;
		entry.failure = failure ?? entry.failure;
		entry.state = entry.failure ? "failed" : "complete";
		entry.socket.state = entry.failure ? "failed" : "closed";
		entry.socket.closeCode = closeCode;
	}
	append(
		entry: SocketRecord,
		direction: Direction,
		payload: SocketPayload | null,
		action: SocketAction,
		source: Frame["source"] = direction === "sent" ? "page" : "server",
	) {
		const info = entry.socket;
		if (action === "dropped") info.dropped++;
		if (direction === "sent" || !["dropped", "failed"].includes(action))
			info[direction]++;
		const text = typeof payload === "string";
		const bytes = text
			? Buffer.byteLength(payload)
			: (payload?.byteLength ?? null);
		const truncated = bytes !== null && bytes > MAX_PAYLOAD;
		const row: Frame = {
			id: entry.id,
			seq: ++info.observed,
			timestamp: Date.now(),
			direction,
			bytes,
			type: text ? "text" : "binary",
			action,
			source,
			ruleId: info.ruleId,
			truncated,
		};
		if (!this.tracked.has(entry)) return row;
		if (payload === null) {
			row.unavailable = true;
			info.unavailable++;
		} else if (truncated) info.truncated++;
		else if (text) row.content = payload;
		else {
			row.content = Buffer.from(payload).toString("base64");
			row.encoding = "base64";
		}
		this.frames.set(row, entry);
		this.bytes += truncated ? 0 : (bytes ?? 0);
		while (this.frames.size > MAX_FRAMES || this.bytes > MAX_BYTES) {
			const oldest = this.frames.entries().next().value;
			if (!oldest) break;
			oldest[1].socket.evicted++;
			this.removeFrame(oldest[0]);
		}
		return row;
	}
	read(
		entry: RequestDetail,
		direction: Direction | undefined,
		content: ContentMode,
	) {
		const frames = [];
		for (const [row, owner] of this.frames) {
			if (owner !== entry || (direction && direction !== row.direction))
				continue;
			const include =
				content === "all" || (content === "text" && row.type === "text");
			frames.push({
				...row,
				content: include ? row.content : undefined,
				encoding: include ? row.encoding : undefined,
			});
		}
		return { id: entry.id, ...entry.socket, frames };
	}
	private removeFrame(frame: Frame) {
		this.frames.delete(frame);
		if (!frame.truncated) this.bytes -= frame.bytes ?? 0;
	}
	forget(entry: RequestDetail) {
		if (!entry.socket) return;
		for (const [id, record] of this.wire)
			if (record === entry) this.wire.delete(id);
		for (const [frame, record] of this.frames)
			if (record === entry) this.removeFrame(frame);
		this.tracked.delete(entry as SocketRecord);
	}
	clearMessages() {
		this.frames.clear();
		this.bytes = 0;
		for (const entry of this.tracked) Object.assign(entry.socket, emptyCounts);
	}
	clear() {
		this.wire.clear();
		this.tracked.clear();
		this.clearMessages();
	}
	attach(client: CDPSession) {
		const created = ({
			requestId,
			url,
			initiator,
		}: EventID & {
			url: string;
			initiator?: { stack?: { callFrames: { functionName: string }[] } };
		}) => {
			// Pair simultaneous proxy sockets by their unique dispatch frame, never by URL.
			const key = initiator?.stack?.callFrames.find((f) =>
				this.proxies.has(f.functionName),
			)?.functionName;
			const proxy = key ? this.proxies.get(key) : undefined;
			if (key) this.proxies.delete(key);
			proxy?.bind(requestId);
			if (!proxy || this.tracked.has(proxy.entry))
				this.wire.set(requestId, proxy?.entry ?? this.open(url, "wire"));
		};
		const request = ({
			requestId,
			request,
		}: EventID & { request: { headers: Record<string, string> } }) => {
			const record = this.wire.get(requestId);
			if (record) record.requestHeaders = headers(request.headers);
		};
		const handshake = ({
			requestId,
			response,
		}: EventID & {
			response: { headers: Record<string, string>; status: number };
		}) => {
			const record = this.wire.get(requestId);
			if (!record) return;
			record.responseHeaders = headers(response.headers);
			record.status = response.status;
			// Only the route knows whether the native socket opened. A delayed CDP
			// event must not overwrite that decision or its failure code.
			if (record.socket.source === "proxy") return;
			if (response.status === 101 || response.status === 200)
				record.socket.state = "open";
			else this.finish(record, "HANDSHAKE_FAILED");
		};
		const frame =
			(direction: Direction) =>
			({ requestId, response: { opcode, payloadData } }: DataEvent) => {
				const feed = this.feeds.get(requestId);
				if (
					feed &&
					direction === "received" &&
					(opcode === 1 || opcode === 2)
				) {
					feed(opcode === 1 ? payloadData : Buffer.from(payloadData, "base64"));
					return;
				}
				const record = this.wire.get(requestId);
				if (!record) return;
				if (opcode === 8) {
					const data = Buffer.from(payloadData, "base64");
					if (data.length >= 2) record.socket.closeCode = data.readUInt16BE();
					return;
				}
				if (record.socket.source === "proxy" || (opcode !== 1 && opcode !== 2))
					return;
				// Chrome reports an empty payloadData for outgoing Blobs of any size.
				// Only the wire observer lacks this information. Routed bytes are known.
				const payload =
					opcode === 1
						? payloadData
						: direction === "sent" && !payloadData
							? null
							: Buffer.from(payloadData, "base64");
				this.append(record, direction, payload, "forwarded");
			};
		const sent = frame("sent"),
			received = frame("received");
		const error = ({ requestId }: EventID) => {
			const record = this.wire.get(requestId);
			if (record && record.socket.source !== "proxy")
				this.finish(
					record,
					record.socket.state === "connecting"
						? "HANDSHAKE_FAILED"
						: "WEBSOCKET_ERROR",
				);
		};
		const close = ({ requestId }: EventID) => {
			const record = this.wire.get(requestId);
			if (!record) return;
			if (record.socket.source !== "proxy")
				this.finish(
					record,
					record.socket.state === "connecting" ? "HANDSHAKE_FAILED" : undefined,
					record.socket.closeCode,
				);
			this.wire.delete(requestId);
		};
		// A document replacement can omit webSocketClosed. Same-document changes
		// use a separate CDP event. Routed sockets are closed by their owner.
		const navigated = ({ frame }: { frame: { parentId?: string } }) => {
			if (frame.parentId) return;
			for (const [id, record] of this.wire) {
				if (record.socket.source !== "wire") continue;
				if (record.state === "pending")
					this.finish(record, undefined, record.socket.closeCode);
				this.wire.delete(id);
			}
		};
		client.on("Page.frameNavigated", navigated);
		client.on("Network.webSocketCreated", created);
		client.on("Network.webSocketWillSendHandshakeRequest", request);
		client.on("Network.webSocketHandshakeResponseReceived", handshake);
		client.on("Network.webSocketFrameSent", sent);
		client.on("Network.webSocketFrameReceived", received);
		client.on("Network.webSocketFrameError", error);
		client.on("Network.webSocketClosed", close);
		return () => {
			this.proxies.clear();
			this.feeds.clear();
			client.off("Page.frameNavigated", navigated);
			client.off("Network.webSocketCreated", created);
			client.off("Network.webSocketWillSendHandshakeRequest", request);
			client.off("Network.webSocketHandshakeResponseReceived", handshake);
			client.off("Network.webSocketFrameSent", sent);
			client.off("Network.webSocketFrameReceived", received);
			client.off("Network.webSocketFrameError", error);
			client.off("Network.webSocketClosed", close);
		};
	}
}
