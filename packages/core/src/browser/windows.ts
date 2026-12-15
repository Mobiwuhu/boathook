import { randomUUID } from "node:crypto";
import { CommandError } from "@boathook/plugin-sdk";
import type { BrowserContext, CDPSession, Page } from "playwright";

async function withWindowConnection<T>(
	context: BrowserContext,
	run: (client: CDPSession) => Promise<T>,
) {
	const browser = context.browser();
	if (!browser)
		throw new CommandError(
			"WINDOWS_UNAVAILABLE",
			"Chrome browser connection is unavailable.",
		);
	const client = await browser.newBrowserCDPSession();
	try {
		return await run(client);
	} finally {
		await client.detach().catch(() => {});
	}
}

export async function createWindowPage(
	context: BrowserContext,
	signal?: AbortSignal,
) {
	return withWindowConnection(context, async (client) => {
		const marker = `about:blank#boathook-window-${randomUUID()}`;
		const ready = Promise.withResolvers<Page>();
		const deadline = AbortSignal.timeout(10_000);
		const wait = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const abort = () => ready.reject(wait.reason);
		const onPage = (page: Page) => {
			if (page.url() === marker) ready.resolve(page);
		};
		void ready.promise.catch(() => {});
		context.on("page", onPage);
		wait.addEventListener("abort", abort, { once: true });
		let targetId: string | undefined;
		try {
			wait.throwIfAborted();
			({ targetId } = await client.send("Target.createTarget", {
				url: marker,
				newWindow: true,
			}));
			const page = await ready.promise;
			const { windowId } = await client.send("Browser.getWindowForTarget", {
				targetId,
			});
			wait.throwIfAborted();
			return { page, windowId };
		} catch (error) {
			if (targetId)
				await client.send("Target.closeTarget", { targetId }).catch(() => {});
			throw error;
		} finally {
			wait.removeEventListener("abort", abort);
			context.off("page", onPage);
		}
	});
}

export async function windowForPage(context: BrowserContext, page: Page) {
	const client = await context.newCDPSession(page);
	try {
		return (await client.send("Browser.getWindowForTarget")).windowId;
	} finally {
		await client.detach().catch(() => {});
	}
}

export async function windowExists(context: BrowserContext, windowId: number) {
	return withWindowConnection(context, async (client) => {
		try {
			await client.send("Browser.getWindowBounds", { windowId });
			return true;
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.includes("Browser window not found")
			)
				return false;
			throw error;
		}
	});
}

export async function inspectPage(
	context: BrowserContext,
	page: Page,
	headless: boolean,
) {
	if (headless)
		throw new CommandError(
			"DEVTOOLS_HEADLESS",
			"Chrome DevTools requires a headed session. Start the session with --headed.",
			2,
		);
	const target = await context.newCDPSession(page);
	let targetId: string;
	try {
		targetId = (await target.send("Target.getTargetInfo")).targetInfo.targetId;
	} finally {
		await target.detach().catch(() => {});
	}
	return withWindowConnection(context, async (client) => {
		const open = await client.send("Target.getDevToolsTarget", { targetId });
		const devtoolsTargetId =
			open.targetId ??
			(await client.send("Target.openDevTools", { targetId })).targetId;
		return { targetId, devtoolsTargetId, reused: Boolean(open.targetId) };
	});
}
