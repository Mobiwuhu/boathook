import type { CDPSession, Page } from "playwright";
import { browserTimeout } from "../runtime/timeout.ts";
import { driverScope } from "./operations.ts";

// Explicitly opt in only at supported driver APIs. No interception of plugin
// arguments, input release, rollback, or page lifecycle calls. Recompute the
// remaining budget for every send, even within one CDP session.
export function driverOptions(limit = Infinity) {
	const { deadline, signal } = driverScope();
	const remaining = browserTimeout(deadline);
	// Patchright treats zero as unlimited. Keep the command deadline in that case.
	return {
		timeout: limit > 0 ? Math.min(limit, remaining) : remaining,
		signal,
	};
}

// Raw input and DOM batches have no options parameter at the point of dispatch.
export function checkDriverDeadline() {
	browserTimeout(driverScope().deadline);
}

// Keep the transport private. Only the command reads its execution budget.
// Detaching has a separate cleanup budget, even if the request was cancelled.
export async function withCDPSession<T>(
	page: Page,
	run: (cdp: Pick<CDPSession, "send">) => Promise<T>,
): Promise<T> {
	checkDriverDeadline();
	const client = await page.context().newCDPSession(page);
	try {
		return await run({
			send: (method, params) => client.send(method, params, driverOptions()),
		});
	} finally {
		// A closed target can reject detach after the command has already taken effect.
		await client.detach().catch(() => {});
	}
}
