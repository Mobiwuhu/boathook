import { compiledExecutable } from "../runtime/executables.ts";
import type { Direction, SocketPayload } from "./socket-history.ts";

export type RequestData = {
	url: string;
	method: string;
	resourceType: string;
	headers: Record<string, string>;
	postData: string | null;
};
export type RequestOverrides = {
	url?: string;
	method?: string;
	headers?: Record<string, string>;
	postData?: string | Uint8Array;
};
export type Fetched = {
	status: number;
	body: Uint8Array;
	headers: Record<string, string>;
};
export type Reply = {
	status?: number;
	body?: string | Uint8Array;
	json?: unknown;
	contentType?: string;
	headers?: Record<string, string>;
	response?: boolean;
};
export type Decision =
	| { kind: "fulfill"; reply: Reply }
	| { kind: "abort"; code?: string }
	| { kind: "continue" | "fallback"; overrides: RequestOverrides };
export type SocketWrite = { direction: Direction; payload: SocketPayload };
export type Task =
	| { kind: "load"; file: string }
	| { kind: "http"; request: RequestData }
	| { kind: "open"; key: string; url: string; protocols: string[] }
	| {
			kind: "message";
			key: string;
			direction: Direction;
			payload: SocketPayload;
	  };
export type Result =
	| { kind: "ready" }
	| Decision
	| { kind: "socket"; proxy: boolean; writes: SocketWrite[]; handled: boolean };
export type ToHandler =
	| { id: number; task: Task }
	| { id: number; response: Fetched }
	| { forget: string }
	| { id: number; fetchError: string };
export type FromHandler =
	| { key: string; output: SocketWrite }
	| { id: number; result: Result }
	| { id: number; fetch: true }
	| { id: number; error: string };

type Pending = {
	resolve: (value: Result) => void;
	reject: (code: string) => void;
	fetch?: () => Promise<Fetched>;
};
// One trusted module instance per rule. A callback never re-enters the CLI queue.
export class Handler {
	private readonly worker = new Worker(
		compiledExecutable
			? "/$bunfs/root/intercept-worker.js"
			: new URL("./intercept-worker.ts", import.meta.url),
		{ smol: true },
	);
	private readonly port: MessagePort;
	private readonly pending = new Map<number, Pending>();
	private next = 0;
	fault?: string;
	constructor(
		private readonly onFault: (code: string) => void,
		output: (key: string, message: SocketWrite) => void,
	) {
		const { port1, port2 } = new MessageChannel();
		this.port = port1;
		const failed = () => this.stop("WORKER_EXIT");
		this.worker.addEventListener("close", failed, { once: true });
		this.worker.onerror = (event) => {
			event.preventDefault();
			failed();
		};
		port1.onmessageerror = failed;
		port1.onmessage = ({ data }: MessageEvent<FromHandler>) => {
			if ("output" in data) {
				if (!this.fault) output(data.key, data.output);
				return;
			}
			const { id } = data;
			const job = this.pending.get(id);
			if (!job) return;
			if ("error" in data) job.reject(data.error);
			else if ("result" in data) job.resolve(data.result);
			else {
				// Consume the only upstream permit synchronously, before any I/O.
				const fetch = job.fetch;
				job.fetch = undefined;
				if (!fetch) {
					job.reject("ALREADY_SENT");
					return;
				}
				void fetch()
					.then((response) => {
						if (this.pending.has(id)) this.send({ id, response });
					})
					.catch((code) => {
						if (this.pending.has(id)) {
							const fetchError =
								typeof code === "string" ? code : "FETCH_FAILED";
							this.send({ id, fetchError });
							job.reject(fetchError);
						}
					});
			}
		};
		this.worker.postMessage(port2, [port2]);
	}
	private send(message: ToHandler) {
		this.port.postMessage(message);
	}
	async call(
		task: Task,
		ms: number,
		fetch?: Pending["fetch"],
		signal?: AbortSignal,
	) {
		signal?.throwIfAborted();
		if (this.fault) throw this.fault;
		if (ms <= 0) throw "TIMEOUT";
		const id = ++this.next;
		const { promise, resolve, reject } = Promise.withResolvers<Result>();
		const cancel = () => reject("CANCELLED");
		const timer = setTimeout(() => this.stop("TIMEOUT"), ms);
		this.pending.set(id, { resolve, reject, fetch });
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			this.send({ id, task });
			return await promise;
		} finally {
			clearTimeout(timer);
			this.pending.delete(id);
			signal?.removeEventListener("abort", cancel);
		}
	}
	forget(key: string) {
		if (!this.fault) this.send({ forget: key });
	}
	stop(code = "REMOVED") {
		if (this.fault) return;
		this.fault = code;
		this.port.close();
		this.worker.terminate();
		for (const job of this.pending.values()) job.reject(code);
		this.pending.clear();
		this.onFault(code);
	}
}
