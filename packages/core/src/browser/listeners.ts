import { t } from "@boathook/i18n";
import { createLogger } from "../runtime/logger.ts";

type Listener = (...args: unknown[]) => unknown;

type ListenerOwner = { listenerFailed(error: unknown): void };

type Subscription = {
	listener: Listener;
	wrapped: Listener;
	pending: Set<Promise<unknown>>;
	owner?: ListenerOwner;
	handled?: boolean;
};

export class BrowserListeners {
	private readonly events = new Map<unknown, Subscription[]>();

	add(
		event: unknown,
		listener: Listener,
		callback: Listener,
		{
			once,
			prepend,
			owner,
		}: { once: boolean; prepend: boolean; owner?: ListenerOwner },
	): Listener {
		const pending = new Set<Promise<unknown>>();
		const onError = (error: unknown) => {
			if (entry.handled) return;
			if (owner) owner.listenerFailed(error);
			else
				createLogger().warn(t("daemon.commands.managedTabOperationFailed"), {
					error: error instanceof Error ? error.message : typeof error,
				});
		};
		const wrapped = (...args: unknown[]) => {
			if (once) this.remove(event, (entry) => entry.wrapped === wrapped);
			// Playwright rethrows listener rejections. Retain promises for explicit
			// removal with behavior "wait" without passing them to its emitter.
			try {
				const result = callback(...args);
				if (!(result instanceof Promise)) return;
				pending.add(result);
				void result.then(
					() => pending.delete(result),
					(error) => {
						pending.delete(result);
						onError(error);
					},
				);
			} catch (error) {
				onError(error);
			}
		};
		const subscriptions = this.events.get(event) ?? [];
		const entry: Subscription = { listener, wrapped, pending, owner };
		if (prepend) subscriptions.unshift(entry);
		else subscriptions.push(entry);
		this.events.set(event, subscriptions);
		return wrapped;
	}

	off(
		event: unknown,
		listener: Listener,
		owner?: ListenerOwner,
	): Listener | undefined {
		return this.remove(
			event,
			(entry) => entry.listener === listener && entry.owner === owner,
		)?.wrapped;
	}

	private remove(
		event: unknown,
		matches: (entry: Subscription) => boolean,
	): Subscription | undefined {
		const subscriptions = this.events.get(event);
		if (!subscriptions) return;
		const index = subscriptions.findLastIndex(matches);
		if (index === -1) return;
		const [entry] = subscriptions.splice(index, 1);
		if (!subscriptions.length) this.events.delete(event);
		return entry;
	}

	clear(
		target: object,
		event: unknown,
		options: unknown,
		owner?: ListenerOwner,
	): unknown {
		const off = Reflect.get(target, "off");
		const behavior = (options as { behavior?: string } | undefined)?.behavior;
		const pending: Promise<unknown>[] = [];
		for (const [name, subscriptions] of this.events) {
			if (event !== undefined && name !== event) continue;
			const kept: Subscription[] = [];
			for (const entry of subscriptions) {
				if (entry.owner !== owner) {
					kept.push(entry);
					continue;
				}
				const { wrapped, pending: calls } = entry;
				Reflect.apply(off, target, [name, wrapped]);
				if (behavior === "wait" || behavior === "ignoreErrors")
					entry.handled = true;
				if (behavior === "wait") pending.push(...calls);
			}
			if (kept.length) this.events.set(name, kept);
			else this.events.delete(name);
		}
		if (behavior === "wait") return Promise.all(pending).then(() => {});
		if (options) return Promise.resolve();
		return target;
	}
}
