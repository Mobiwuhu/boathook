import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { t, withLanguage } from "@boathook/i18n";
import { activateRetention } from "../packages/core/src/session/retention-worker.ts";
import { assertUpgradeCompatibility } from "../packages/core/src/session/upgrade-compatibility.ts";

import { readLocalLanguage } from "../packages/core/src/storage/language.ts";

type RunningSession = { name: string; state: "running"; pid: number };
type Session = RunningSession | { name: string; state: "stopped" | "unknown" };

const [entry, mode] = process.argv.slice(2);
const env: NodeJS.ProcessEnv = { ...process.env, BOATHOOK_SESSION: "" };
delete env.BUN_BE_BUN;

function isSession(value: unknown): value is Session {
	if (!value || typeof value !== "object") return false;
	const { name, state, pid } = value as Record<string, unknown>;
	return (
		typeof name === "string" &&
		/^[a-z0-9][a-z0-9_.-]*$/i.test(name) &&
		(state === "stopped" ||
			state === "unknown" ||
			(state === "running" &&
				typeof pid === "number" &&
				Number.isSafeInteger(pid) &&
				pid > 0))
	);
}

async function previousCommand(...args: string[]): Promise<unknown> {
	if (!entry)
		throw new Error(
			t("release.installUpgrade.couldNotFindPreviousCommandEntry"),
		);
	const child = Bun.spawn([entry, "--json", ...args], {
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, output, errors] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	let result: {
		ok?: boolean;
		data?: unknown;
		error?: { message?: string };
	} | null;
	try {
		result = JSON.parse(output);
	} catch {
		throw new Error(
			errors.trim() || t("release.installUpgrade.previousInvalidReply"),
		);
	}
	if (code !== 0 || result?.ok !== true)
		throw new Error(
			result?.error?.message ??
				(errors.trim() || t("release.installUpgrade.previousCommandFailed")),
		);
	return result.data;
}

async function runningSessions(): Promise<RunningSession[]> {
	const sessions = await previousCommand("session", "list");
	if (!Array.isArray(sessions) || !sessions.every(isSession))
		throw new Error(
			t("release.installUpgrade.oldReturnedAnInvalidSessionList"),
		);
	const unknown = sessions.filter(({ state }) => state === "unknown");
	if (unknown.length)
		throw new Error(
			t("release.installUpgrade.unableConfirmSessionStatus") +
				unknown.map(({ name }) => name).join("、") +
				t("release.installUpgrade.pleaseConfirmTheseSessionsHaveStopped"),
		);
	return sessions.filter(
		(session): session is RunningSession => session.state === "running",
	);
}

async function confirm(names: string): Promise<boolean> {
	writeFileSync(
		"/dev/tty",
		t("release.installUpgrade.closingRunningSessionsBrowserProfilesAnd", {
			names,
		}),
	);
	const lines = createInterface({ input: process.stdin });
	try {
		for await (const line of lines) return /^y(es)?$/i.test(line.trim());
		return false;
	} finally {
		lines.close();
	}
}

// The installed executable owns its daemons. Resolve its management paths
// from its own catalog before stopping the first approved process.
async function shutdownCommands() {
	const catalog = (await previousCommand("--llms-full")) as {
		commands?: { name: string }[];
	};
	function resolve(action: string) {
		const matches = catalog.commands?.filter(
			({ name }) => name === action || name === `session ${action}`,
		);
		if (matches?.length !== 1 || !matches[0])
			throw new Error(
				t("release.installUpgrade.cannotDetermineInstalledCommand", { action }),
			);
		return matches[0].name.split(" ");
	}
	return { status: resolve("status"), stop: resolve("stop") };
}

async function stopForUpgrade() {
	const running = await runningSessions();
	if (!running.length) return;
	const names = running.map(({ name }) => name).join("、");
	if (mode === "--check-stopped")
		throw new Error(
			t("release.installUpgrade.sessionsAreStillRunningOldVersion", { names }),
		);
	if (mode !== "--yes") {
		if (!process.stdin.isTTY)
			throw new Error(
				t("release.installUpgrade.upgradeRequiresClosingSessions") +
					names +
					t("release.installUpgrade.pleasePassYesConfirmOrStop"),
			);
		if (!(await confirm(names)))
			throw new Error(
				t("release.installUpgrade.upgradeCancelledContinuingCurrentVersion"),
			);
	}

	const approved = new Map(running.map(({ name, pid }) => [name, pid]));
	const current = await runningSessions();
	if (current.some(({ name, pid }) => approved.get(name) !== pid))
		throw new Error(
			t("release.installUpgrade.runningSessionsHaveChangedPleaseRerun"),
		);
	const commands = await shutdownCommands();
	const stopped: string[] = [];
	for (const { name, pid } of current) {
		try {
			const session = await previousCommand(...commands.status, name);
			if (
				!isSession(session) ||
				session.name !== name ||
				session.state === "unknown"
			)
				throw new Error(
					t("release.installUpgrade.unableConfirmCurrentSessionStatus"),
				);
			let receipt: unknown;
			if (session.state === "running") {
				if (session.pid !== pid)
					throw new Error(
						t("release.installUpgrade.sessionHasBeenReopenedPleaseConfirm", {
							name,
						}),
					);
				receipt = await previousCommand(...commands.stop, name);
			}
			stopped.push(name);
			if (
				receipt &&
				typeof receipt === "object" &&
				"checkpoint" in receipt &&
				receipt.checkpoint === "retained"
			)
				throw new Error(
					t("release.installUpgrade.sessionHasExitedAndPreservedPreviously"),
				);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const pending = current
				.filter(({ name }) => !stopped.includes(name))
				.map(({ name }) => name);
			throw new Error(
				t("release.installUpgrade.session") +
					name +
					t("release.installUpgrade.notProperlyShutDownOldVersion") +
					message +
					t("release.installUpgrade.stopped") +
					(stopped.join("、") || t("release.installUpgrade.none")) +
					t("release.installUpgrade.notYetConfirmedStopped") +
					pending.join("、"),
			);
		}
	}
}

async function activate() {
	const [target, source] = process.argv.slice(4);
	if (!entry || !target)
		throw new Error(t("release.installUpgrade.missingEntrySwitch"));
	await activateRetention(entry, source ?? target, async () => {
		const link = Bun.spawn(
			[
				"bash",
				join(import.meta.dir, "install-entry.sh"),
				target,
				...(source ? [source] : []),
			],
			{
				env,
				stdout: "inherit",
				stderr: "inherit",
			},
		);
		if ((await link.exited) !== 0)
			throw new Error(t("release.installUpgrade.failedSwitchEntry"));
	});
}

await withLanguage(await readLocalLanguage(), async () => {
	try {
		if (mode === "--activate") await activate();
		else {
			await assertUpgradeCompatibility();
			if (mode !== "--inspect") await stopForUpgrade();
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
});
