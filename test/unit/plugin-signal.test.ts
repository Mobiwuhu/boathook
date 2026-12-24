import { expect, mock, test } from "bun:test";
import { pluginSignal } from "../../packages/core/src/plugins/signal.ts";

test("plugin cancellation is isolated from the host and from other commands", async () => {
	const host = new AbortController();
	const onError = mock(() => {});
	const signal = pluginSignal(host.signal, onError);
	const peer = pluginSignal(host.signal, onError);
	const notified = mock(() => {});
	host.signal.addEventListener("abort", notified);
	peer.addEventListener("abort", notified);
	signal.onabort = async () => {
		throw new Error("async");
	};
	signal.addEventListener("abort", (event) => {
		event.stopImmediatePropagation();
		throw new Error("sync");
	});
	const reason = new Error("cancel");
	host.abort(reason);
	await Promise.resolve();
	expect(signal.reason).toBe(reason);
	expect(onError).toHaveBeenCalledTimes(2);
	expect(notified).toHaveBeenCalledTimes(2);
});

test("plugin signals keep native cancellation, removal and listener identity", async () => {
	const host = new AbortController();
	const onError = mock(() => {});
	const signal = pluginSignal(host.signal, onError);
	const removed = mock(() => {});
	const listener = { handleEvent: mock(() => {}) };
	signal.addEventListener("abort", removed);
	signal.removeEventListener("abort", removed);
	signal.onabort = removed;
	expect(signal.onabort).toBe(removed);
	signal.onabort = null;
	signal.addEventListener("abort", listener);
	signal.addEventListener("abort", listener);
	const downstream = AbortSignal.any([signal]);
	const request = new Request("https://example.test/", { signal });
	host.abort();
	expect(removed).not.toHaveBeenCalled();
	expect(listener.handleEvent).toHaveBeenCalledTimes(1);
	expect(onError).not.toHaveBeenCalled();
	expect(downstream.aborted).toBe(true);
	expect(request.signal.aborted).toBe(true);
	expect(pluginSignal(host.signal, onError).aborted).toBe(true);
});
