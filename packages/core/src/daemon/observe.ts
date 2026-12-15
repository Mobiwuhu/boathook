import type { PageActivity } from "../browser/activity.ts";
import type { TabState } from "../browser/tabs.ts";
import type { PageInvocation } from "../commands/definitions/definition.ts";
import { handleSnapshot } from "../commands/snapshot.ts";
import { CommandTimeout, withTimeout } from "../runtime/timeout.ts";
import type { CommandExecution } from "./scheduler.ts";

async function snapshot({ target, identity }: PageInvocation) {
	const root = target();
	const response = await handleSnapshot(root, {
		values: false,
		observation: true,
		json: true,
		identity,
	});
	if (!response.ok) throw new Error(response.error);
	const url = URL.parse(root.url());
	return {
		origin:
			url && /^https?:$/.test(url.protocol)
				? url.origin + url.pathname
				: url?.protocol,
		snapshot: response.data,
	};
}

export type Observation = {
	tabId: string;
	status: "completed" | "failed" | "busy" | "timeout";
	network?: ReturnType<PageActivity["summary"]>;
} & Partial<Awaited<ReturnType<typeof snapshot>>>;

// The action has already succeeded. Only the read can time out. The scheduler
// tracks the browser operation through cleanup even after we send a receipt.
export async function observe(
	tab: TabState,
	activity: PageActivity | undefined,
	execution: CommandExecution,
	usePage: (
		signal: AbortSignal,
		read: typeof snapshot,
	) => ReturnType<typeof snapshot>,
): Promise<Observation> {
	const tabId = tab.identity.id;
	const budget = Math.min(
		3000,
		(execution.executionDeadline ?? Infinity) - performance.now() - 50,
	);
	if (budget <= 0) return { tabId, status: "timeout" };
	if (!activity) return { tabId, status: "busy" };
	const cancellation = new AbortController();
	const signal = AbortSignal.any([execution.signal, cancellation.signal]);
	try {
		return await withTimeout(async () => {
			const read = async (): Promise<Observation> => {
				const waited = await activity.settle(signal);
				signal.throwIfAborted();
				const result = await usePage(signal, snapshot);
				return {
					tabId,
					status: "completed",
					...result,
					network: activity.summary(waited),
				};
			};
			const result = execution.tryRead
				? execution.tryRead(tabId, read)
				: read();
			return result ?? { tabId, status: "busy" as const };
		}, budget);
	} catch (error) {
		return {
			tabId,
			status:
				error instanceof CommandTimeout || signal.aborted
					? "timeout"
					: "failed",
		};
	} finally {
		cancellation.abort();
	}
}
