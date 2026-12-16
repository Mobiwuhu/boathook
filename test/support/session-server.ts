import { EventEmitter } from "node:events";
import type { BrowserContext, CDPSession, Page } from "playwright";
import {
	type ServerDeps,
	type ServerOptions,
	startServer,
} from "../../packages/core/src/daemon/execute.ts";
import { openSessionSocket } from "../../packages/core/src/daemon/server.ts";

export async function mockPageConnection() {
	return Object.assign(new EventEmitter(), {
		send: async () => ({}),
	}) as unknown as CDPSession;
}

function preparePage(page: Page, context: BrowserContext): Page {
	page.context ??= () => context;
	page.once ??= (() => page) as Page["once"];
	page.off ??= (() => page) as Page["off"];
	page.isClosed ??= () => false;
	page.close ??= async () => {};
	return page;
}

export async function startTestServer(
	deps: Omit<ServerDeps, "sessionName">,
	{ socketPath, idleTimeoutMs }: { socketPath: string; idleTimeoutMs: number },
	onShutdown: () => Promise<void>,
	options?: ServerOptions,
): ReturnType<typeof startServer> {
	const { page, context } = deps;
	preparePage(page, context);
	context.newCDPSession ??= mockPageConnection;
	context.pages ??= () => [page];
	for (const existing of context.pages()) preparePage(existing, context);
	context.on ??= (() => context) as typeof context.on;
	const openPage = context.newPage;
	if (openPage)
		context.newPage = async () =>
			preparePage(await openPage.call(context), context);
	const socket = await openSessionSocket(socketPath);
	const instance = { id: crypto.randomUUID(), pid: process.pid, socketPath };
	try {
		return await startServer(
			{ sessionName: "qa", ...deps },
			{ socket, instance, idleTimeoutMs },
			async () => {
				try {
					await onShutdown();
				} finally {
					socket.close();
				}
			},
			options,
		);
	} catch (error) {
		socket.close();
		throw error;
	}
}
