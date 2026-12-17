import { t } from "@boathook/i18n";
import type { Response } from "../ipc/result.ts";

export type PublishedState = {
	readonly readStatus?: () => Promise<Response>;
	readonly traceStartedAt?: number;
	readonly listTabs: () => Response;
};

export function traceStatus({ traceStartedAt }: PublishedState): Response {
	if (traceStartedAt === undefined)
		return { ok: true, data: t("commands.queries.noTraceRecordingActive") };
	const elapsed = Math.floor((Date.now() - traceStartedAt) / 1000);
	return {
		ok: true,
		data: t("commands.queries.traceRecordingInProgressSElapsed", { elapsed }),
	};
}
