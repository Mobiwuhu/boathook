import { t } from "@boathook/i18n";
import type { StepResult } from "./runner.ts";

type WebhookPayload = {
	type: "flow";
	name: string;
	status: "passed" | "failed";
	summary: {
		total: number;
		passed: number;
		failed: number;
	};
	duration_ms: number;
	failures: { step: number; error: string }[];
	timestamp: string;
};

/**
 * Format a flow result into a webhook payload.
 */
export function formatFlowWebhookPayload(
	flowName: string,
	results: StepResult[],
	durationMs: number,
): WebhookPayload {
	const passed = results.filter((r) => r.passed).length;
	const failed = results.filter((r) => !r.passed).length;

	return {
		type: "flow",
		name: flowName,
		status: failed > 0 ? "failed" : "passed",
		summary: {
			total: results.length,
			passed,
			failed,
		},
		duration_ms: durationMs,
		failures: results
			.filter((r) => !r.passed)
			.map((r) => ({
				step: r.stepNum,
				error: r.error ?? t("flows.webhook.stepFailed", { stepNum: r.stepNum }),
			})),
		timestamp: new Date().toISOString(),
	};
}

/**
 * Send a webhook payload to the given URL. Fire-and-forget — does not throw.
 */
export async function sendWebhook(
	url: string,
	payload: unknown,
	headers?: Record<string, string>,
): Promise<void> {
	try {
		await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...headers,
			},
			body: JSON.stringify(payload),
		});
	} catch {
		// Fire-and-forget: swallow errors to avoid blocking the command
	}
}
