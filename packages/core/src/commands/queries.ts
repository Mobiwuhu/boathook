import { t } from "@boathook/i18n";
import type { Response } from "../ipc/result.ts";

export type PublishedState = {
	readonly traceStartedAt?: number;
	readonly videoStatus: () => string;
	readonly listTabs: () => Response;
};

export function traceStatus({
	traceStartedAt,
}: Pick<PublishedState, "traceStartedAt">): Response {
	if (traceStartedAt === undefined)
		return { ok: true, data: t("commands.queries.noTraceRecordingActive") };
	const elapsed = Math.floor((Date.now() - traceStartedAt) / 1000);
	return {
		ok: true,
		data: t("commands.queries.traceRecordingInProgressSElapsed", { elapsed }),
	};
}
