import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { profileBrowserProcess } from "../browser/close.ts";
import { selectBuiltinCommand } from "../commands/catalog.ts";
import { commandTimeoutMs } from "../config/session.ts";
import { readToken } from "../ipc/auth.ts";
import { probeTimeoutMs, sendPayload, socketListening } from "../ipc/client.ts";
import { instanceCommand } from "../ipc/protocol.ts";
import type { CommandSuccess } from "../ipc/result.ts";
import { commandTimings } from "../runtime/timeout.ts";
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
			t("session.request.couldNotConfirmSessionSOriginal"),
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
		new CommandError(
			"SESSION_BUSY",
			t("session.request.temporarilyCouldNotConfirmSessionInstance"),
			3,
		);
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
			t("session.notFound", { name }),
		);
	}
	return record;
}

export async function sessionRequest(
	name: string,
	payload: Record<string, unknown> & {
		command: string;
		timeout?: number;
	},
) {
	const paths = sessionPaths(name);
	const { config } = await requireSession(paths, name);
	const [root = "", ...actions] = payload.command.split(" ");
	const selected = selectBuiltinCommand(root, actions);
	const { queueMs, responseMs } = commandTimings({
		defaultTimeoutMs: selected?.definition?.defaultTimeoutMs,
		cliMs: payload.timeout,
		configMs: commandTimeoutMs(config),
	});
	const stopped = async (): Promise<never> => {
		await readSessionProcess(paths);
		throw new CommandError(
			"SESSION_STOPPED",
			t("session.request.sessionHasStoppedPleaseRestartIt", {
				name,
				name2: name,
			}),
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
				queueTimeout: queueMs,
			},
			responseMs,
		);
	} catch (error) {
		if (error instanceof Error && error.message === "DAEMON_NOT_RUNNING")
			return stopped();
		if (error instanceof Error && error.message === "DAEMON_TIMEOUT") {
			throw new CommandError(
				"COMMAND_OUTCOME_UNKNOWN",
				t("session.request.sessionDidNotReturnResultBefore"),
				3,
			);
		}
		throw new CommandError(
			"SESSION_DISCONNECTED",
			t("session.request.connectionSessionHasBeenLostPlease", { name }),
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
