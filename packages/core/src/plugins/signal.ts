// Keep a native signal for fetch and other platform APIs. Only the plugin's
// own notification handlers cross this boundary, never the host's listeners.
export function pluginSignal(
	host: AbortSignal | undefined,
	onError: () => void,
): AbortSignal {
	const signal = AbortSignal.any(host ? [host] : []);
	const handlers = new WeakMap<
		EventListenerOrEventListenerObject,
		EventListener
	>();
	const events: EventTarget = signal;
	const add = events.addEventListener.bind(signal);
	const remove = events.removeEventListener.bind(signal);
	function guard(listener: EventListenerOrEventListenerObject) {
		const wrapped = handlers.get(listener);
		if (wrapped) return wrapped;
		const notify = (event: Event) => {
			try {
				const result =
					typeof listener === "function"
						? listener.call(signal, event)
						: listener.handleEvent(event);
				void Promise.resolve(result).catch(onError);
			} catch {
				onError();
			}
		};
		handlers.set(listener, notify);
		return notify;
	}
	events.addEventListener = (type, listener, options) =>
		add(type, listener ? guard(listener) : listener, options);
	events.removeEventListener = (type, listener, options) =>
		remove(
			type,
			listener ? (handlers.get(listener) ?? listener) : listener,
			options,
		);
	let handler: AbortSignal["onabort"] = null;
	Object.defineProperty(signal, "onabort", {
		get: () => handler,
		set(value: AbortSignal["onabort"]) {
			handler = typeof value === "function" ? value : null;
			Reflect.set(
				AbortSignal.prototype,
				"onabort",
				handler && guard(handler),
				signal,
			);
		},
	});
	return signal;
}
