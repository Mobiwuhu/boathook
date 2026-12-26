import { AsyncLocalStorage } from "node:async_hooks";
import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type {
	Decision,
	Fetched,
	FromHandler,
	Reply,
	RequestData,
	Result,
	SocketWrite,
	Task,
	ToHandler,
} from "./handler.ts";
import type { SocketPayload } from "./socket-history.ts";

let handle: (...args: unknown[]) => unknown;
const responses = new Map<
	number,
	{ resolve: (data: Fetched) => void; reject: (code: string) => void }
>();
const sockets = new Map<string, Connection>();
const invocation = new AsyncLocalStorage<{
	key: string;
	writes: SocketWrite[];
	active: boolean;
	opening: boolean;
}>();
type Listener = (message: SocketPayload) => unknown;
class Connection {
	proxy = false;
	sent?: Listener;
	received?: Listener;
	constructor(
		readonly options: Extract<Task, { kind: "open" }>,
		private readonly emit: (event: FromHandler) => void,
	) {}
	side(server: boolean) {
		return {
			url: () => this.options.url,
			protocols: () => [...this.options.protocols],
			connectToServer: () => {
				if (
					server ||
					this.proxy ||
					invocation.getStore()?.key !== this.options.key ||
					!invocation.getStore()?.opening ||
					!invocation.getStore()?.active
				)
					throw new Error("INVALID_CONNECTION");
				this.proxy = true;
				return this.side(true);
			},
			onMessage: (listener: Listener) => {
				if (typeof listener !== "function") throw new Error("INVALID_LISTENER");
				if (server) this.received = listener;
				else this.sent = listener;
			},
			send: (message: SocketPayload) => {
				const current = invocation.getStore();
				const key = this.options.key;
				if (!sockets.has(key)) return;
				if (typeof message !== "string" && !(message instanceof Uint8Array))
					throw new Error("INVALID_MESSAGE");
				const output: SocketWrite = {
					direction: server ? "sent" : "received",
					payload: typeof message === "string" ? message : Buffer.from(message),
				};
				// A delayed push can outlive the callback that scheduled it. The host still checks the socket owner.
				if (current?.key === key && current.active) current.writes.push(output);
				else this.emit({ key, output });
			},
		};
	}
}
async function socketTask(
	task: Extract<Task, { kind: "open" | "message" }>,
	send: (event: FromHandler) => void,
): Promise<Result> {
	const { key } = task;
	const writes: SocketWrite[] = [];
	const current = { key, writes, active: true, opening: task.kind === "open" };
	return invocation.run(current, async () => {
		try {
			if (task.kind === "open") {
				const socket = new Connection(task, send);
				sockets.set(key, socket);
				await handle(socket.side(false));
				return { kind: "socket", proxy: socket.proxy, handled: true, writes };
			}
			const socket = sockets.get(key);
			if (!socket) throw new Error("CLOSED");
			const listener = socket[task.direction];
			if (listener)
				await listener(
					typeof task.payload === "string"
						? task.payload
						: Buffer.from(task.payload),
				);
			else if (socket.proxy)
				writes.push({ direction: task.direction, payload: task.payload });
			return {
				kind: "socket",
				proxy: socket.proxy,
				handled: !!listener,
				writes,
			};
		} finally {
			current.active = false;
		}
	});
}

async function requestTask(
	id: number,
	data: RequestData,
	send: (message: FromHandler) => void,
): Promise<Result> {
	let decision: Decision | undefined;
	let fetched: object | undefined;
	let started = false;
	let violation: string | undefined;
	const invalid = (code: string): never => {
		violation = code;
		throw new Error(code);
	};
	const decide = async (action: Decision) => {
		if (decision || (started && action.kind === "fallback"))
			return invalid("ALREADY_SENT");
		decision = action;
	};
	const request = {
		url: () => data.url,
		method: () => data.method,
		resourceType: () => data.resourceType,
		headers: () => ({ ...data.headers }),
		postData: () => data.postData,
		postDataJSON: () =>
			data.postData === null ? null : JSON.parse(data.postData),
	};
	const route = {
		request: () => request,
		abort: (code?: string) => decide({ kind: "abort", code }),
		fallback: (...args: unknown[]) =>
			args.length ? invalid("INVALID_OPTIONS") : decide({ kind: "fallback" }),
		fulfill: ({
			response,
			...reply
		}: Omit<Reply, "response"> & { response?: unknown } = {}) => {
			if (response !== undefined && (!fetched || response !== fetched))
				return invalid("INVALID_RESPONSE");
			return decide({
				kind: "fulfill",
				reply: { ...reply, response: response !== undefined },
			});
		},
		fetch: async (options: { maxRedirects?: number } = {}) => {
			if (started || decision) return invalid("ALREADY_SENT");
			if (
				Object.keys(options).some((k) => k !== "maxRedirects") ||
				(options.maxRedirects ?? 0) !== 0
			)
				return invalid("INVALID_OPTIONS");
			started = true;
			const result = await new Promise<Fetched>((resolve, reject) => {
				responses.set(id, { resolve, reject });
				send({ id, fetch: true });
			});
			const body = Buffer.from(result.body);
			fetched = {
				status: () => result.status,
				ok: () => result.status >= 200 && result.status < 300,
				json: async () => JSON.parse(body.toString()),
				text: async () => body.toString(),
				headers: () => ({ ...result.headers }),
			};
			return fetched;
		},
	};
	try {
		await handle(route, request);
	} catch {
		if (!decision) throw new Error(violation ?? "HANDLER_THROWN");
	}
	if (!decision) throw new Error(violation ?? "NO_DECISION");
	return decision;
}

self.onmessage = ({ data: port }: MessageEvent<MessagePort>) => {
	self.onmessage = null;
	const send = (data: FromHandler) => port.postMessage(data);
	port.onmessage = async ({ data }: MessageEvent<ToHandler>) => {
		if ("forget" in data) {
			sockets.delete(data.forget);
			return;
		}
		const { id } = data;
		if ("response" in data) {
			responses.get(id)?.resolve(data.response);
			responses.delete(id);
			return;
		}
		if ("fetchError" in data) {
			responses.get(id)?.reject(data.fetchError);
			responses.delete(id);
			return;
		}
		const { task } = data;
		try {
			let result: Result;
			if (task.kind === "load") {
				if (!(await stat(task.file)).isFile()) throw new Error("LOAD_FAILED");
				handle = (await import(pathToFileURL(task.file).href)).default;
				if (typeof handle !== "function") throw new Error("INVALID_EXPORT");
				result = { kind: "ready" };
			} else if (task.kind === "http")
				result = await requestTask(id, task.request, send);
			else result = await socketTask(task, send);
			send({ id, result });
		} catch (error) {
			const code = error instanceof Error ? error.message : "";
			const known = [
				"ALREADY_SENT",
				"INVALID_OPTIONS",
				"INVALID_RESPONSE",
				"NO_DECISION",
				"INVALID_EXPORT",
			];
			send({
				id,
				error: known.includes(code)
					? code
					: task.kind === "load"
						? "LOAD_FAILED"
						: "HANDLER_THROWN",
			});
		} finally {
			responses.delete(id);
		}
	};
};
