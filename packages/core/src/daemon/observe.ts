import { t } from "@boathook/i18n";
import { isCommandError } from "@boathook/plugin-sdk";
import { errors } from "playwright";
import type { PageActivity } from "../browser/activity.ts";
import type { TabState } from "../browser/tabs.ts";
import type { PageInvocation } from "../commands/definitions/definition.ts";
import { handleSnapshot } from "../commands/snapshot.ts";
import { childOperation } from "../runtime/operation.ts";
import { CommandTimeout, optionalWaitMs } from "../runtime/timeout.ts";
import type { CommandExecution } from "./supervisor.ts";

const OBSERVE_TIMEOUT_MS = 5_000;

async function snapshot(
	{ target, identity, request }: PageInvocation,
	baseId?: string,
) {
	const root = target();
	const response = await handleSnapshot(root, {
		observation: { baseId },
		json: request.json,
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
	status: "completed" | "failed" | "busy" | "timeout" | "skipped";
	error?: { code: "TAB_GONE"; message: string };
	network?: ReturnType<PageActivity["summary"]>;
} & Partial<Awaited<ReturnType<typeof snapshot>>>;

// The action has already succeeded. Only the read can time out. The scheduler
// tracks the browser operation through cleanup even after we send a receipt.
export async function observe(
	tab: TabState,
	activity: PageActivity | undefined,
	execution: CommandExecution,
	usePage: (
		execution: CommandExecution,
		read: typeof snapshot,
	) => ReturnType<typeof snapshot>,
): Promise<Observation> {
	const tabId = tab.identity.id;
	const budget = optionalWaitMs(
		execution.executionDeadline,
		OBSERVE_TIMEOUT_MS,
	);
	if (budget <= 0)
		return { tabId, status: "timeout", network: activity?.summary(0) };
	if (!activity) return { tabId, status: "busy" };
	let settlingAt: number | undefined;
	let waited: number | undefined;
	const start = () =>
		childOperation(
			execution.signal,
			budget,
			async (signal, executionDeadline): Promise<Observation> => {
				settlingAt = performance.now();
				waited = await activity.settle(signal);
				signal.throwIfAborted();
				const result = await usePage({ signal, executionDeadline }, snapshot);
				return {
					tabId,
					status: "completed",
					...result,
					network: activity.summary(waited),
				};
			},
		);
	try {
		const result = execution.tryRead
			? execution.tryRead(tabId, start)
			: start().result;
		return result
			? await result
			: { tabId, status: "busy", network: activity.summary(0) };
	} catch (error) {
		const network = activity.summary(
			waited ??
				(settlingAt === undefined
					? 0
					: Math.round(performance.now() - settlingAt)),
		);
		if (isCommandError(error) && error.code === "TAB_GONE")
			return {
				tabId,
				network,
				status: "failed",
				error: { code: error.code, message: t("daemon.actionResult.tabGone") },
			};
		const timedOut =
			error instanceof CommandTimeout ||
			error instanceof errors.TimeoutError ||
			execution.signal.aborted;
		return { tabId, network, status: timedOut ? "timeout" : "failed" };
	}
}
