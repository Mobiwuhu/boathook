import type { Page } from "playwright";
import {
	type ServerDeps,
	type ServerOptions,
	startServer,
} from "../../packages/core/src/daemon/execute.ts";
import { openSessionSocket } from "../../packages/core/src/daemon/server.ts";

function preparePage(page: Page): Page {
	page.once ??= (() => page) as Page["once"];
	page.isClosed ??= () => false;
	return page;
}

export async function startTestServer(
	deps: Omit<ServerDeps, "sessionName">,
	{ socketPath, idleTimeoutMs }: { socketPath: string; idleTimeoutMs: number },
	onShutdown: () => Promise<void>,
	options?: ServerOptions,
): ReturnType<typeof startServer> {
	const { page, context } = deps;
	preparePage(page);
	context.pages ??= () => [page];
	context.on ??= (() => context) as typeof context.on;
	const openPage = context.newPage;
	if (openPage)
		context.newPage = async () => preparePage(await openPage.call(context));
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
