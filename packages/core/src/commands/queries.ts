import type { Response } from "../ipc/result.ts";

export type PublishedState = {
	readonly readStatus?: () => Promise<Response>;
	readonly traceStartedAt?: number;
	readonly listTabs: () => Response;
};

export function traceStatus({ traceStartedAt }: PublishedState): Response {
	if (traceStartedAt === undefined)
		return { ok: true, data: "No trace recording active." };
	const elapsed = Math.floor((Date.now() - traceStartedAt) / 1000);
	return {
		ok: true,
		data: `Trace recording in progress (${elapsed}s elapsed)`,
	};
}
