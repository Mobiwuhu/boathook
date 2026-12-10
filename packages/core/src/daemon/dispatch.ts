import { pluginError } from "@boathook/plugin-sdk";
import type { Request, Response } from "../ipc/protocol.ts";

export async function dispatchRequest(
	request: Request,
	execute: (request: Request) => Promise<Response>,
): Promise<Response> {
	if (request.session !== undefined)
		return {
			ok: false,
			code: "INVALID_SESSION_TARGET",
			error: "请用 CLI 的 --session 选择受管会话，并用 --tab 选择标签。",
			exitCode: 2,
		};
	try {
		return await execute(request);
	} catch (error) {
		return pluginError(error);
	}
}
