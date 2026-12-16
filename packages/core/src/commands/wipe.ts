import type { Response } from "../ipc/protocol.ts";
import type { ContextInvocation } from "./definitions/definition.ts";

export async function handleWipe({
	clipboard,
	sessionContext,
	tabs,
	tabPage,
	resumeTab,
	clearWebStorage,
	signal,
}: Pick<
	ContextInvocation,
	| "clipboard"
	| "sessionContext"
	| "tabs"
	| "tabPage"
	| "resumeTab"
	| "clearWebStorage"
	| "signal"
>): Promise<Response> {
	const failures: string[] = [];
	async function attempt(action: string, run: () => Promise<unknown>) {
		signal.throwIfAborted();
		try {
			await run();
		} catch (error) {
			failures.push(
				`Failed to ${action}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		signal.throwIfAborted();
	}

	signal.throwIfAborted();
	try {
		const [initialTab, ...otherTabs] = tabs.list();
		const first = initialTab ?? (await tabs.newTab());
		for (const tab of otherTabs.reverse()) {
			await attempt("close tab", () => tabs.close(tab));
		}
		await attempt("navigate to about:blank", async () => {
			await resumeTab(first);
			tabs.activate(first);
			await tabPage(first).goto("about:blank");
			// Only an explicit reset discards a detached selection.
			first.selectedFrame = undefined;
		});
		await attempt("clear cookies", () => sessionContext.clearCookies());
		await attempt("clear web storage", async () => {
			if (!clearWebStorage)
				throw new Error("The managed Chrome extension is unavailable.");
			await clearWebStorage();
		});
	} finally {
		delete clipboard.text;
		tabs.clearMemory(true);
	}

	if (failures.length > 0)
		return {
			ok: false,
			code: "WIPE_INCOMPLETE",
			error: ["Session wipe incomplete.", ...failures].join("\n"),
		};
	return { ok: true, data: "Session wiped." };
}
