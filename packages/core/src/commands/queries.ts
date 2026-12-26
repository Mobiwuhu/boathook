import { t } from "@boathook/i18n";
import { jsonResponse, type Response } from "../ipc/result.ts";

export type PublishedState = {
	readonly traceStartedAt?: number;
	readonly json?: boolean;
	readonly videoStatus: (json?: boolean) => Response;
	readonly listTabs: () => Response;
};

export function traceStatus({
	traceStartedAt,
	json,
}: Pick<PublishedState, "traceStartedAt" | "json">): Response {
	if (json)
		return jsonResponse({
			recording: traceStartedAt !== undefined,
			startedAt: traceStartedAt,
			elapsedSeconds:
				traceStartedAt === undefined
					? undefined
					: Math.floor((Date.now() - traceStartedAt) / 1000),
		});
	if (traceStartedAt === undefined)
		return { ok: true, data: t("commands.queries.noTraceRecordingActive") };
	const elapsed = Math.floor((Date.now() - traceStartedAt) / 1000);
	return {
		ok: true,
		data: t("commands.queries.traceRecordingInProgressSElapsed", { elapsed }),
	};
}
