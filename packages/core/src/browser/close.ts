import { readlink, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext } from "playwright";
import { inspectProcess, signalProcess } from "../runtime/process-identity.ts";

export function readProfileLock(profile: string) {
	return readlink(join(profile, "SingletonLock")).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		},
	);
}

async function profileLockPid(profile: string): Promise<number | undefined> {
	const owner = await readProfileLock(profile);
	const pid = Number(owner?.match(/-(\d+)$/)?.[1]);
	if (Number.isSafeInteger(pid) && pid > 0) return pid;
}

export async function profileBrowserProcess(profile: string) {
	const pid = await profileLockPid(profile);
	if (pid === undefined) return undefined;
	const physicalProfile = await realpath(profile);
	const identity = inspectProcess(pid);
	const profileArgument = [profile, physicalProfile]
		.map((path) => `--user-data-dir=${path}`)
		.find((argument) => identity?.hasArgument(argument));
	if (profileArgument) return { pid, profileArgument };
}

// A profile lock is evidence of use, not permission to kill its owner.
// Recheck both the profile and this daemon's random instance marker at signal time.
export function terminateOwnedChrome(
	browser: Awaited<ReturnType<typeof profileBrowserProcess>>,
	marker: string | undefined,
) {
	if (!browser || !marker) return false;
	const { pid, profileArgument } = browser;
	const owner = inspectProcess(pid);
	if (!owner?.hasArgument(marker) || !owner.hasArgument(profileArgument))
		return false;
	return signalProcess(owner.group === pid ? -pid : pid, "SIGKILL");
}

export async function closeProfileBrowser(
	context: BrowserContext,
	profile: string,
): Promise<void> {
	const pid = await profileLockPid(profile).catch(() => undefined);
	const close = context.close();
	if (pid === undefined) return close;
	// Chromium can exit before Playwright finishes closing its process pipes.
	// Wait for either completion or the managed profile's Chrome process to exit.
	let timer: ReturnType<typeof setInterval> | undefined;
	const exited = new Promise<void>((done) => {
		timer = setInterval(() => {
			try {
				process.kill(pid, 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") done();
			}
		}, 50);
	});
	try {
		await Promise.race([close, exited]);
	} finally {
		clearInterval(timer);
	}
}
