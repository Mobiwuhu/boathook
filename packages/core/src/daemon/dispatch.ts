import { pluginError } from "@boathook/plugin-sdk";
import {
	type BatchItemResponse,
	type BatchRequest,
	type CommandFailure,
	isBatchRequest,
	type ProtocolResponse,
	type Request,
	type Response,
} from "../ipc/protocol.ts";

type Execute = (request: Request) => Promise<Response>;

export async function dispatchRequest(
	request: Request | BatchRequest,
	execute: Execute,
): Promise<ProtocolResponse> {
	function invalidTarget(): CommandFailure {
		return {
			ok: false,
			code: "INVALID_SESSION_TARGET",
			error: "请用 CLI 的 --session 选择受管会话，并用 --tab 选择标签。",
			exitCode: 2,
		};
	}
	async function executeOne(entry: Request): Promise<Response> {
		if (entry.session !== undefined) return invalidTarget();
		try {
			return await execute(entry);
		} catch (error) {
			return pluginError(error);
		}
	}

	if (!isBatchRequest(request)) return executeOne(request);
	if (request.session !== undefined) return invalidTarget();
	const results: BatchItemResponse[] = [];
	for (const entry of request.batch) {
		const response = await executeOne({
			...entry,
			tab: entry.tab ?? request.tab,
			snapshotId: entry.snapshotId ?? request.snapshotId,
			timeout: entry.timeout ?? request.timeout,
			session: entry.session ?? request.session,
			json: entry.json ?? request.json,
			token: request.token,
		});
		results.push({ cmd: entry.cmd, ...response });
		if (
			!response.ok &&
			(!request.continueOnError ||
				response.code === "COMMAND_OUTCOME_UNKNOWN" ||
				response.code === "COMMAND_NOT_STARTED")
		)
			return { ok: true, batch: results, stoppedEarly: true };
	}
	return { ok: true, batch: results };
}
