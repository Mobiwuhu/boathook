import { lstatSync } from "node:fs";
import { lstat, readlink, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import {
	profileBrowserProcess,
	readProfileLock,
	terminateOwnedChrome,
} from "../browser/close.ts";
import { sendPayload, socketListening } from "../ipc/client.ts";
import {
	idleShutdownCommand,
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
import { sessionStore } from "../storage/index.ts";
import {
	clearStartingInstance,
	profileInUse,
	readStartingInstance,
	readStartup,
} from "./admission.ts";
import type { SessionPaths } from "./paths.ts";
import {
	isProcessAlive,
	isSessionDaemonProcess,
	stopDrainMs,
} from "./process.ts";
import { readSessionProcess, running } from "./request.ts";
import { SessionStopError } from "./stop-error.ts";
import { readOwner } from "./store.ts";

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

// Called only under the session lock, with admission excluded. Never signal a
// process here. An inaccessible PID or an unfamiliar Chrome lock needs a retry.
export async function clearAbandonedInstance(
	paths: SessionPaths,
	name: string,
) {
	const startup = await readStartup(paths);
	if (
		startup &&
		(startup.name !== name ||
			(startup.ownerPid && isProcessAlive(startup.ownerPid)))
	)
		return false;
	const published = sessionStore(paths.dir).endpoint();
	const owner = await readOwner(paths);
	for (const instance of [published, startup?.instance, owner]) {
		if (!instance) continue;
		const { pid, socketPath, id } = instance;
		if (
			!id ||
			!socketPath ||
			(socketPath !== paths.socketPath && (await socketListening(socketPath)))
		)
			return false;
		const daemon = isSessionDaemonProcess(
			pid,
			instanceArgument(socketPath, id),
		);
		if (daemon || (daemon === undefined && isProcessAlive(pid))) return false;
	}
	const lock = await readProfileLock(paths.profilePath);
	if (lock !== undefined) {
		const pid = Number(lock.match(/-(\d+)$/)?.[1]);
		if (
			!Number.isSafeInteger(pid) ||
			pid <= 0 ||
			lock !== `${hostname()}-${pid}` ||
			(await profileBrowserProcess(paths.profilePath)) ||
			isProcessAlive(pid)
		)
			return false;
	}
	const chromeSocket = join(paths.profilePath, "SingletonSocket");
	const cookie = join(paths.profilePath, "SingletonCookie");
	const socketLink = lstatSync(chromeSocket, { throwIfNoEntry: false });
	const cookieLink = lstatSync(cookie, { throwIfNoEntry: false });
	if (socketLink) {
		if (!socketLink.isSymbolicLink()) return false;
		const address = await readlink(chromeSocket);
		if (!isAbsolute(address) || (await socketListening(address))) return false;
	}
	if (cookieLink && !cookieLink.isSymbolicLink()) return false;
	if (await socketListening(paths.socketPath)) return false;
	if (lock !== (await readProfileLock(paths.profilePath))) return false;
	await clearAbandonedSocket(paths.socketPath);
	if (lock) {
		// Unlink only profile-local links, never the targets in Chrome's temp directory.
		if (socketLink) await rm(chromeSocket);
		if (cookieLink) await rm(cookie);
		await rm(join(paths.profilePath, "SingletonLock"));
	}

	for (const instance of [published, startup?.instance]) {
		if (instance) sessionStore(paths.dir).finishStop(instance.id);
	}
	if (owner) await rm(paths.ownerPath);
	if (startup) await clearStartingInstance(paths);
	return true;
}

async function sessionOwners(paths: SessionPaths, emergency: boolean) {
	let published: Awaited<ReturnType<typeof readSessionProcess>> = null;
	let starting: Awaited<ReturnType<typeof readStartingInstance>>;
	try {
		published = await readSessionProcess(paths);
		starting = await readStartingInstance(paths);
	} catch (error) {
		if (
			!emergency ||
			!(error instanceof CommandError) ||
			error.code !== "STORAGE_UNAVAILABLE"
		)
			throw error;
	}
	// The private marker has no credentials. Only a matching OS process can authorize a signal.
	const instance =
		starting ?? published ?? (emergency ? await readOwner(paths) : null);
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
		id: instance?.id,
		starting: starting !== undefined,
		token: instance?.id === published?.id ? published?.token : undefined,
		emergency,
		daemon,
		chrome,
		terminateChrome: () => terminateOwnedChrome(browser, marker),
		released: async () =>
			!daemon() &&
			!chrome() &&
			!(await socketListening(paths.socketPath)) &&
			!(await profileBrowserProcess(paths.profilePath)),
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
		emergency,
		released,
	}: Awaited<ReturnType<typeof sessionOwners>>,
	acknowledged: boolean,
): Promise<boolean> {
	if (await waitUntil(released, acknowledged ? cleanupGraceMs : 0))
		return false;

	let interrupted = false;
	const currentDaemon = daemon();
	if (currentDaemon && !acknowledged) {
		interrupted = signalProcess(
			currentDaemon,
			emergency ? "SIGUSR2" : "SIGTERM",
		);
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

// Automatic expiry must never fall back to signaling processes or an
// unconditional stop if ownership, activity or the reply changed.
export async function stopIfStillIdle(
	paths: SessionPaths,
	id: string,
	lastUsedAt: string,
): Promise<boolean> {
	const endpoint = await readSessionProcess(paths);
	if (!endpoint || endpoint.id !== id) return false;
	const { token } = endpoint;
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
	mode: "normal" | "unreadable" = "normal",
): Promise<ShutdownReceipt | undefined> {
	const owners = await sessionOwners(paths, mode === "unreadable");
	const hadOwner = Boolean(owners.daemon() || owners.chrome());
	let token = owners.token;
	let retainFor: string | undefined;
	if (mode === "unreadable") {
		// Authenticate the socket before requesting a stop without writes. If
		// it cannot respond, only the existing process markers can authorize it.
		const active =
			token &&
			(await running(paths).catch((error: unknown) => {
				if (!owners.daemon()) throw error;
				return null;
			}));
		if (active) {
			if (!active.id || active.id !== owners.id) throw shutdownBusy();
			retainFor = active.id;
		} else {
			if (!owners.daemon() && !owners.chrome()?.owned) return;
			token = undefined;
		}
	}
	const response = token
		? await sendPayload(
				paths.socketPath,
				{
					command: shutdownCommand,
					token,
					...(retainFor && {
						input: { id: retainFor, retainCheckpoint: true },
					}),
				},
				stopReplyMs,
			).catch(() => undefined)
		: undefined;
	if (response && !response.ok) {
		if (retainFor && response.code === "COMMAND_NOT_STARTED")
			throw shutdownBusy();
		if (response.code === "STORAGE_BUSY")
			throw new CommandError(response.code, response.error, 3);
	}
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
	// A killed daemon cannot run its own cleanup. Keep its recovery marker
	// until the same instance is removed. Emergency stops never need a store.
	if (mode === "normal" && owners.id && !receipt)
		sessionStore(paths.dir).finishStop(owners.id);
	await rm(paths.ownerPath, { force: true });
	if (mode === "normal" && owners.starting) await clearStartingInstance(paths);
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
