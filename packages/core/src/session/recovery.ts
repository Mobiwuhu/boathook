import { lstat, rm } from "node:fs/promises";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import {
	profileBrowserProcess,
	terminateOwnedChrome,
} from "../browser/close.ts";
import { readToken } from "../ipc/auth.ts";
import { sendPayload, socketListening } from "../ipc/client.ts";
import {
	idleShutdownCommand,
	type ShutdownFailure,
	type ShutdownReceipt,
	shutdownCommand,
	shutdownFailureSchema,
	shutdownReceiptSchema,
} from "../ipc/protocol.ts";
import {
	inspectProcess,
	instanceArgument,
	signalProcess,
} from "../runtime/process-identity.ts";
import { clearStartingInstance, readStartingInstance } from "./admission.ts";
import type { SessionPaths } from "./paths.ts";
import { isSessionDaemonProcess, stopDrainMs } from "./process.ts";
import { profileInUse, readSessionProcess } from "./request.ts";

const cleanupGraceMs = 5_000;
const stopReplyMs = stopDrainMs + cleanupGraceMs + 1_000;
const terminationMs = 2_000;

function shutdownBusy() {
	return new CommandError(
		"SESSION_BUSY",
		t("session.recovery.couldNotConfirmSessionAndBrowser"),
		3,
	);
}

// The caller holds the session lock through release of the profile and socket.
export async function clearAbandonedSocket(path: string): Promise<void> {
	const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!entry) return;
	if (!entry.isSocket() || (await socketListening(path))) throw shutdownBusy();
	await rm(path, { force: true });
}

async function sessionOwners(paths: SessionPaths) {
	const published = await readSessionProcess(paths);
	const starting = await readStartingInstance(paths);
	// A launch is recorded after the predecessor has released the profile.
	const instance = starting ?? published;
	const marker =
		instance?.socketPath === paths.socketPath
			? instanceArgument(paths.socketPath, instance.id)
			: undefined;
	const browser = await profileBrowserProcess(paths.profilePath);
	function daemon() {
		if (instance && marker && isSessionDaemonProcess(instance.pid, marker))
			return instance.pid;
	}
	function chrome() {
		if (!browser) return undefined;
		const identity = inspectProcess(browser.pid);
		if (identity?.hasArgument(browser.profileArgument))
			return {
				pid: browser.pid,
				owned: marker !== undefined && identity.hasArgument(marker),
			};
	}
	return {
		starting: starting !== undefined,
		unpublished: starting !== undefined && starting.id !== published?.id,
		daemon,
		chrome,
		terminateChrome: () => terminateOwnedChrome(browser, marker),
		released: async () =>
			!daemon() && !chrome() && !(await profileInUse(paths)),
	};
}

async function waitUntil(
	ready: () => boolean | Promise<boolean>,
	timeout: number,
): Promise<boolean> {
	const deadline = performance.now() + timeout;
	while (!(await ready())) {
		if (performance.now() >= deadline) return false;
		await Bun.sleep(50);
	}
	return true;
}

export async function waitForBrowserShutdown(
	paths: SessionPaths,
): Promise<void> {
	if (!(await waitUntil(async () => !(await profileInUse(paths)), 10_000)))
		throw shutdownBusy();
}

async function stopOwnedProcesses(
	{
		daemon,
		chrome,
		terminateChrome,
		released,
	}: Awaited<ReturnType<typeof sessionOwners>>,
	acknowledged: boolean,
): Promise<boolean> {
	if (await waitUntil(released, acknowledged ? cleanupGraceMs : 0))
		return false;

	let interrupted = false;
	const currentDaemon = daemon();
	if (currentDaemon && !acknowledged) {
		interrupted = signalProcess(currentDaemon, "SIGTERM");
		if (await waitUntil(released, stopReplyMs)) return interrupted;
	}
	const stuckDaemon = daemon();
	if (stuckDaemon) {
		interrupted = signalProcess(stuckDaemon, "SIGKILL") || interrupted;
		if (!(await waitUntil(() => !daemon(), terminationMs)))
			throw shutdownBusy();
	}
	const currentChrome = chrome();
	if (currentChrome?.owned) {
		interrupted = signalProcess(currentChrome.pid, "SIGTERM") || interrupted;
		if (await waitUntil(released, terminationMs)) return interrupted;
		interrupted = terminateChrome() || interrupted;
	}
	if (!(await waitUntil(released, terminationMs))) throw shutdownBusy();
	return interrupted;
}

export class SessionStopError extends CommandError {
	constructor(
		message: string,
		readonly data: ShutdownFailure & { state: "stopped" },
	) {
		super(
			"STOP_FAILED",
			t("session.recovery.sessionStopped", {
				checkpoint: data.checkpoint,
				message,
			}),
			1,
		);
	}
}

// Automatic expiry must never fall back to signaling processes or an
// unconditional stop if ownership, activity or the reply changed.
export async function stopIfStillIdle(
	paths: SessionPaths,
	id: string,
	lastUsedAt: string,
): Promise<boolean> {
	const token = readToken(paths.tokenPath);
	if (!token) return false;
	const response = await sendPayload(
		paths.socketPath,
		{ command: idleShutdownCommand, token, input: { id, lastUsedAt } },
		stopReplyMs,
	);
	if (!response.ok) {
		if (response.code === "COMMAND_NOT_STARTED") return false;
		throw new CommandError("STOP_FAILED", response.error, 1);
	}
	shutdownReceiptSchema.parse(response.data);
	return true;
}

export async function stopRunning(
	paths: SessionPaths,
): Promise<ShutdownReceipt | undefined> {
	const owners = await sessionOwners(paths);
	const hadOwner = Boolean(owners.daemon() || owners.chrome());
	const token = owners.unpublished ? undefined : readToken(paths.tokenPath);
	const response = token
		? await sendPayload(
				paths.socketPath,
				{ command: shutdownCommand, token },
				stopReplyMs,
			).catch(() => undefined)
		: undefined;
	// A failed checkpoint keeps the daemon alive for a retry. A disposal
	// report means teardown ran, so verify profile release before reporting it.
	const failure =
		response && !response.ok && response.report?.format === "json"
			? {
					message: response.error,
					data: shutdownFailureSchema.parse(response.report.data),
				}
			: undefined;
	if (
		response &&
		!response.ok &&
		!failure &&
		response.code !== "COMMAND_NOT_STARTED"
	)
		throw new CommandError("STOP_FAILED", response.error, 1);

	const receipt = response?.ok
		? shutdownReceiptSchema.parse(response.data)
		: undefined;
	const interrupted = await stopOwnedProcesses(owners, !!(receipt || failure));
	await clearAbandonedSocket(paths.socketPath);
	await rm(paths.processPath, { force: true });
	await rm(paths.tokenPath, { force: true });
	if (owners.starting) await clearStartingInstance(paths);
	if (failure)
		throw new SessionStopError(failure.message, {
			...failure.data,
			state: "stopped",
		});
	return (
		receipt ??
		(hadOwner || interrupted ? { checkpoint: "retained" } : undefined)
	);
}
