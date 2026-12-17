import { join } from "node:path";
import { t } from "@boathook/i18n";
import { isCommandError } from "@boathook/plugin-sdk";
import { readLocalConfig } from "../config/session.ts";
import { collectUnusedPluginPackages } from "../plugins/retention.ts";
import { createLogger } from "../runtime/logger.ts";
import { stateRoot } from "../storage/paths.ts";
import { isPathLocked } from "./lock.ts";
import { type SessionPaths, sessionPaths } from "./paths.ts";
import { sessionActivity } from "./request.ts";
import { listDirectories, readSession, type SessionRecord } from "./store.ts";
import { isPendingLoginSession } from "./templates.ts";

const minute = 60_000;
type RemoveExpired = (name: string) => Promise<boolean>;

export async function removalCandidate(
	paths: SessionPaths,
	record: SessionRecord,
	duration: number | undefined,
) {
	if (
		!duration ||
		record.profileProbe ||
		(await isPendingLoginSession(record.name))
	)
		return;
	const { instance, lastUsedAt } = await sessionActivity(paths);
	if (!lastUsedAt) return;
	const now = Date.now();
	const deadline = Date.parse(lastUsedAt) + duration;
	const checkAt = instance?.activeCommand ? now + minute : deadline;
	return { instance, lastUsedAt, checkAt, due: checkAt <= now };
}

// A scan only nominates candidates. The supervisor checks the live policy
// and the current profile again inside the same lock as manual removal.
export async function sweepSessions(removeExpired: RemoveExpired) {
	const deleteIfIdleFor = (await readLocalConfig()).session?.deleteIfIdleFor;
	if (!deleteIfIdleFor) return;
	const logger = createLogger();
	let removed = false;
	let next = Infinity;
	const directories = await listDirectories(join(stateRoot(), "sessions"));
	for (const dir of directories) {
		try {
			const record = await readSession(join(dir, "session.json"));
			if (!record) continue;
			const paths = sessionPaths(record.name);
			if (paths.dir !== dir) continue;
			const candidate = await removalCandidate(paths, record, deleteIfIdleFor);
			if (!candidate) {
				// A restart can revoke the checkpoint before its new daemon is ready.
				// The lock can delay exit, but never authorizes removal.
				if (await isPathLocked(paths.lockPath))
					next = Math.min(next, Date.now() + minute);
				continue;
			}
			if (!candidate.due) {
				next = Math.min(next, candidate.checkAt);
				continue;
			}
			if (await removeExpired(record.name)) {
				removed = true;
				logger.info(t("session.retention.deletedExpiredSession"), {
					session: record.name,
				});
			} else next = Math.min(next, Date.now() + minute);
		} catch (error) {
			if (
				isCommandError(error) &&
				["SESSION_NOT_FOUND", "LOGIN_IN_PROGRESS"].includes(error.code)
			)
				continue;
			if (!isCommandError(error) || error.code !== "SESSION_BUSY")
				logger.warn(t("session.retention.cannotVerifySessionSkippingCleanup"), {
					error: String(error),
				});
			next = Math.min(next, Date.now() + minute);
		}
	}
	if (removed) await collectUnusedPluginPackages();
	return Number.isFinite(next)
		? Math.max(1000, Math.min(next - Date.now(), minute))
		: undefined;
}
