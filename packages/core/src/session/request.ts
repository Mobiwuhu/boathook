import { CommandError } from "@boathook/plugin-sdk";
import { profileBrowserProcess } from "../browser/close.ts";
import { readToken } from "../ipc/auth.ts";
import { probeTimeoutMs, sendPayload, socketListening } from "../ipc/client.ts";
import { instanceCommand } from "../ipc/protocol.ts";
import type { CommandSuccess } from "../ipc/result.ts";
import { MAX_TIMEOUT_MS, resolveTimeout } from "../runtime/timeout.ts";
import { type SessionPaths, sessionPaths } from "./paths.ts";
import { instanceSchema, readProcess, readSession } from "./store.ts";
import { readLastUsed } from "./usage.ts";

export async function readSessionProcess(paths: SessionPaths) {
	const record = await readProcess(paths.processPath);
	if (
		record &&
		record.socketPath !== paths.socketPath &&
		(await socketListening(record.socketPath).catch(() => true))
	)
		throw new CommandError(
			"SESSION_BUSY",
			"无法确认会话的原 socket 已释放。请用启动该会话的 CLI 执行 session stop 后重试。",
			3,
		);
	return record;
}

export async function profileInUse(paths: SessionPaths): Promise<boolean> {
	if (await socketListening(paths.socketPath)) return true;
	await readSessionProcess(paths);
	return Boolean(await profileBrowserProcess(paths.profilePath));
}

export async function running(paths: SessionPaths) {
	const record = await readSessionProcess(paths);
	const token = readToken(paths.tokenPath);
	if (!token) return null;
	const busy = () =>
		new CommandError("SESSION_BUSY", "暂时无法确认会话实例，请稍后重试。", 3);
	const reply = await sendPayload(
		paths.socketPath,
		{ command: instanceCommand, token },
		probeTimeoutMs,
	).catch((error: unknown) => {
		if (error instanceof Error && error.message === "DAEMON_NOT_RUNNING")
			return null;
		throw busy();
	});
	if (!reply || (!reply.ok && reply.code === "COMMAND_NOT_STARTED"))
		return null;
	const instance = instanceSchema.safeParse(
		reply.ok && "data" in reply ? reply.data : null,
	);
	if (!instance.success || instance.data.socketPath !== paths.socketPath)
		throw busy();
	if (record?.id !== instance.data.id) throw busy();
	return instance.data;
}

export async function sessionActivity(paths: SessionPaths) {
	const instance = await running(paths);
	const lastUsedAt = instance
		? (instance.lastUsedAt ?? null)
		: await readLastUsed(paths.usagePath);
	return { instance, lastUsedAt };
}

export async function requireSession(paths: SessionPaths, name: string) {
	const record = await readSession(paths.sessionPath);
	if (record?.name !== name) {
		throw new CommandError(
			"SESSION_NOT_FOUND",
			`找不到会话 ${name}。请先使用 boathook session start ${name} 启动它。`,
		);
	}
	return record;
}

export async function sessionRequest(
	name: string,
	payload: Record<string, unknown> & {
		timeout?: number;
	},
) {
	const paths = sessionPaths(name);
	const { config } = await requireSession(paths, name);
	const budget = resolveTimeout(payload.timeout, config.commands.timeout);
	const waitMs = Math.min(2 * budget + 1_000, MAX_TIMEOUT_MS);
	const stopped = async (): Promise<never> => {
		await readSessionProcess(paths);
		throw new CommandError(
			"SESSION_STOPPED",
			`会话 ${name} 已停止。请使用 boathook session start ${name} 重开。`,
		);
	};
	const token = readToken(paths.tokenPath);
	if (!token) return stopped();
	try {
		return await sendPayload(
			paths.socketPath,
			{
				...payload,
				token,
				queueTimeout: budget,
			},
			waitMs,
		);
	} catch (error) {
		if (error instanceof Error && error.message === "DAEMON_NOT_RUNNING")
			return stopped();
		if (error instanceof Error && error.message === "DAEMON_TIMEOUT") {
			throw new CommandError(
				"COMMAND_OUTCOME_UNKNOWN",
				"会话未在等待时间内返回结果。请先检查状态或页面再决定是否重试。",
				3,
			);
		}
		throw new CommandError(
			"SESSION_DISCONNECTED",
			`会话 ${name} 的连接已断开。请先查看 status。`,
			1,
		);
	}
}

export async function sessionCommand(
	name: string,
	payload: Parameters<typeof sessionRequest>[1],
	failureCode = "COMMAND_FAILED",
): Promise<CommandSuccess> {
	const result = await sessionRequest(name, payload);
	if (!result.ok)
		throw new CommandError(
			result.code ?? failureCode,
			result.error,
			result.exitCode ?? 1,
		);
	return result;
}
