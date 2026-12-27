import { lstatSync } from "node:fs";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { timingsForCommand } from "../commands/call.ts";
import { commandTimeoutMs } from "../config/record.ts";
import { probeTimeoutMs, sendPayload, socketListening } from "../ipc/client.ts";
import { instanceCommand } from "../ipc/protocol.ts";
import type { CommandSuccess } from "../ipc/result.ts";
import type { Endpoint } from "../storage/contract.ts";
import { sessionStore } from "../storage/index.ts";
import { type SessionPaths, sessionPaths } from "./paths.ts";
import { instanceSchema, readStoredSession } from "./store.ts";

export async function readSessionProcess(
	paths: SessionPaths,
	record = sessionStore(paths.dir).endpoint(),
) {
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
	if (!record || record.socketPath !== paths.socketPath) return null;
	const socket = lstatSync(paths.socketPath, { throwIfNoEntry: false });
	if (socket && (!socket.isSocket() || socket.uid !== process.getuid?.()))
		throw new CommandError(
			"SESSION_BUSY",
			t("session.request.temporarilyCouldNotConfirmSessionInstance"),
			3,
		);
	return record;
}

export async function running(paths: SessionPaths, endpoint?: Endpoint | null) {
	const record = await readSessionProcess(paths, endpoint);
	if (!record) return null;
	const { token } = record;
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
	if (
		record.id !== instance.data.id ||
		record.pid !== instance.data.pid ||
		record.socketPath !== paths.socketPath
	)
		throw busy();
	return instance.data;
}

export async function sessionActivity(
	paths: SessionPaths,
	stoppedAt: string | null,
	endpoint?: Endpoint | null,
) {
	const instance = await running(paths, endpoint);
	const lastUsedAt = instance ? (instance.lastUsedAt ?? null) : stoppedAt;
	return { instance, lastUsedAt };
}

export function requireStoredSession(paths: SessionPaths, name: string) {
	const saved = readStoredSession(paths.dir);
	if (saved?.record.name !== name) {
		throw new CommandError(
			"SESSION_NOT_FOUND",
			t("session.notFound", { name }),
		);
	}
	return saved;
}

export function requireSession(paths: SessionPaths, name: string) {
	return requireStoredSession(paths, name).record;
}

export async function sessionRequest(
	name: string,
	payload: Record<string, unknown> & {
		command: string;
		timeout?: number;
	},
) {
	const paths = sessionPaths(name);
	const { config } = requireSession(paths, name);
	const { responseMs } = timingsForCommand(payload, commandTimeoutMs(config));
	const stopped = (): never => {
		throw new CommandError(
			"SESSION_STOPPED",
			t("session.request.sessionHasStoppedPleaseRestartIt", {
				name,
				name2: name,
			}),
		);
	};
	const token = (await readSessionProcess(paths))?.token;
	if (!token) return stopped();
	try {
		return await sendPayload(
			paths.socketPath,
			{
				...payload,
				token,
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
