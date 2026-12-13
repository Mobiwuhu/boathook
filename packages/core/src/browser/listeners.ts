type Listener = (...args: unknown[]) => unknown;

type Subscription = {
	listener: Listener;
	wrapped: Listener;
	pending: Set<Promise<unknown>>;
	lifecycle: boolean;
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
			lifecycle,
		}: { once: boolean; prepend: boolean; lifecycle: boolean },
	): Listener {
		const pending = new Set<Promise<unknown>>();
		const wrapped = (...args: unknown[]) => {
			if (once) this.remove(event, (entry) => entry.wrapped === wrapped);
			const result = callback(...args);
			if (result instanceof Promise) {
				pending.add(result);
				const settle = () => pending.delete(result);
				void result.then(settle, settle);
			}
			return result;
		};
		const subscriptions = this.events.get(event) ?? [];
		const entry = { listener, wrapped, pending, lifecycle };
		if (prepend) subscriptions.unshift(entry);
		else subscriptions.push(entry);
		this.events.set(event, subscriptions);
		return wrapped;
	}

	off(
		event: unknown,
		listener: Listener,
		lifecycle: boolean,
	): Listener | undefined {
		return this.remove(
			event,
			(entry) => entry.listener === listener && (lifecycle || !entry.lifecycle),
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
		lifecycle: boolean,
	): unknown {
		const off = Reflect.get(target, "off");
		const pending: Promise<unknown>[] = [];
		for (const [name, subscriptions] of this.events) {
			if (event !== undefined && name !== event) continue;
			const kept: Subscription[] = [];
			for (const entry of subscriptions) {
				if (entry.lifecycle && !lifecycle) {
					kept.push(entry);
					continue;
				}
				const { wrapped, pending: calls } = entry;
				Reflect.apply(off, target, [name, wrapped]);
				pending.push(...calls);
			}
			if (kept.length) this.events.set(name, kept);
			else this.events.delete(name);
		}
		const behavior = (options as { behavior?: string } | undefined)?.behavior;
		if (behavior === "wait") return Promise.all(pending).then(() => {});
		if (options) return Promise.resolve();
		return target;
	}
}
