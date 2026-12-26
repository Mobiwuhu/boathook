// Runs in the document. Patchright 1.66 converts Blob asynchronously, so order
// must be preserved before its binding sees the next send or close.
export function openSocket(id: string, proxy: boolean, timeout: number) {
	type Routed = WebSocket & {
		_id: string;
		_ws?: WebSocket;
		readyState: number;
	};
	const { __pwWebSocketBinding: emit, __pwWebSocketDispatch: dispatch } =
		globalThis as typeof globalThis & {
			__pwWebSocketBinding: (message: object) => Promise<void>;
			__pwWebSocketDispatch: (request: { id: string; type: string }) => void;
		};
	// The driver's socket map is private. Capture only this receiver with a
	// synchronous dispatch, and restore the prototype before any page callback.
	const proto = WebSocket.prototype as WebSocket & {
		_apiEnsureOpened?: () => void;
	};
	if (!proto._apiEnsureOpened || !emit || !dispatch) return false;
	let selected: Routed | undefined;
	const descriptor = Object.getOwnPropertyDescriptor(proto, "_apiEnsureOpened");
	try {
		Object.defineProperty(proto, "_apiEnsureOpened", {
			configurable: true,
			value(this: Routed) {
				selected = this;
			},
		});
		dispatch({ id, type: "ensureOpened" });
	} finally {
		if (descriptor)
			Object.defineProperty(proto, "_apiEnsureOpened", descriptor);
		else delete proto._apiEnsureOpened;
	}
	const socket = selected;
	if (
		!socket ||
		socket._id !== id ||
		socket.readyState !== WebSocket.CONNECTING
	)
		return false;
	const send = socket.send.bind(socket);
	const close = socket.close.bind(socket);
	let pending: Promise<void> | undefined;
	let closing = false;
	let failed = false;
	let bytes = 0;
	let count = 0;
	function fail() {
		if (failed) return;
		failed = true;
		void emit({ type: "onClosePage", id, code: 1006, wasClean: false });
	}
	socket.send = (value) => {
		if (failed || closing) return;
		if (
			socket.readyState !== WebSocket.OPEN ||
			(!pending && !(value instanceof Blob))
		)
			return send(value);
		// A Blob snapshots a view (including its offset) before the caller can mutate it.
		const data =
			typeof value === "string" || value instanceof Blob
				? value
				: new Blob([value as BlobPart]);
		const size =
			typeof data === "string"
				? new TextEncoder().encode(data).length
				: data.size;
		bytes += size;
		if (++count > 1000 || bytes > 4 * 1024 * 1024) return fail();
		const task = (pending ?? Promise.resolve())
			.then(async () => {
				if (failed) return;
				const payload =
					typeof data === "string"
						? data
						: new Uint8Array(await data.arrayBuffer()).toBase64();
				if (failed || socket.readyState === WebSocket.CLOSED) return;
				await emit({
					type: "onMessageFromPage",
					id,
					data: { isBase64: typeof data !== "string", data: payload },
				});
			})
			.catch(fail)
			.finally(() => {
				bytes -= size;
				count--;
				if (pending === task) pending = undefined;
			});
		pending = task;
	};
	socket.close = (code, reason) => {
		if (closing) return;
		if (
			!pending ||
			(code !== undefined && code !== 1000 && (code < 3000 || code > 4999))
		)
			return close(code, reason);
		closing = true;
		socket.readyState = WebSocket.CLOSING;
		const timer = setTimeout(fail, timeout);
		void pending.then(() => {
			clearTimeout(timer);
			if (!failed && socket.readyState !== WebSocket.CLOSED)
				close(code, reason);
		});
	};
	dispatch({ id, type: proxy ? "connect" : "ensureOpened" });
	if (!proxy) return true;
	const upstream = socket._ws;
	if (!upstream) return false;
	return new Promise<boolean>((resolve) => {
		const opened = () => finish(true);
		const rejected = () => finish(false);
		const timer = setTimeout(rejected, timeout);
		function finish(ok: boolean) {
			clearTimeout(timer);
			upstream?.removeEventListener("open", opened);
			upstream?.removeEventListener("close", rejected);
			resolve(ok);
		}
		upstream.addEventListener("open", opened);
		upstream.addEventListener("close", rejected);
	});
}
