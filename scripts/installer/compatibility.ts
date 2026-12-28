import { basename, join } from "node:path";
import { t } from "@boathook/i18n";
import { isCommandError, PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import { z } from "zod";
import { enabledPluginSpecs } from "../../packages/core/src/config/session.ts";
import { importProductPlugin } from "../../packages/core/src/plugins/modules.ts";
import { profileNameSchema } from "../../packages/core/src/session/name.ts";
import { namedId } from "../../packages/core/src/session/paths.ts";
import {
	readStoredSession,
	requireSessionProfile,
	sessionDirectories,
} from "../../packages/core/src/session/store.ts";
import { tabSnapshotSchema } from "../../packages/core/src/session/tab-state.ts";
import { readTemplate } from "../../packages/core/src/session/template-record.ts";
import { storage } from "../../packages/core/src/storage/index.ts";
import { stateRoot } from "../../packages/core/src/storage/paths.ts";
import type { Session } from "./index.ts";
import { Refusal, unknownKeys } from "./records.ts";

const identity = z.object({ name: profileNameSchema });
function pending(name: string): never {
	throw new Refusal(t("release.database.pending", { name }));
}

const checkpointVersion = tabSnapshotSchema.shape.version.value;

function tabIssue(path: string, snapshot: unknown): string | undefined {
	if (snapshot === null) return;
	if (tabSnapshotSchema.safeParse(snapshot).success) return;
	const version =
		typeof snapshot === "object" &&
		snapshot !== null &&
		"version" in snapshot &&
		typeof snapshot.version === "number"
			? snapshot.version
			: undefined;
	if (version !== undefined && version !== checkpointVersion)
		return t("session.upgradeCompatibility.tabCheckpointFormatShouldBeBut", {
			version,
			checkpointVersion,
			path,
		});
	return t("session.upgradeCompatibility.tabCheckpointDoesNotMatchFormat", {
		checkpointVersion,
		path,
	});
}

export async function assertUpgradeCompatibility(
	sessions?: Session[],
	ignored = unknownKeys(sessions ?? []),
): Promise<void> {
	const issues: string[] = [];
	const running = new Map<string, number>();
	for (const session of sessions ?? []) {
		if (session.state === "running") running.set(session.name, session.pid);
	}
	const root = stateRoot();
	const inventory = storage().sessionInventory(root);
	const keys = new Set(inventory.keys);
	const directories = await sessionDirectories(keys);
	const path = storage().settings(root).location;
	for (const key of storage().templates(root).keys()) await readTemplate(key);
	for (const directory of directories.sort()) {
		const key = basename(directory);
		// A directory alone does not identify a session. Runtime-only keys
		// still participate in the launch and daemon checks below.
		if (!keys.has(key) || ignored.has(key)) continue;
		const snapshot = inventory.get(key);
		// A failed launch may have no published session for the old CLI to list.
		// Only the owner of the profile lock can clear its reservation.
		if (snapshot.reservation !== null || snapshot.starting) {
			const record = snapshot.reservation ?? snapshot.saved?.record;
			const name = identity.safeParse(record).data?.name;
			pending(name && namedId(name) === key ? name : key);
		}
		let saved: ReturnType<typeof readStoredSession>;
		try {
			saved = readStoredSession(directory, false, snapshot.saved);
		} catch (error) {
			if (
				isCommandError(error) &&
				(error.code === "STORAGE_BUSY" || error.code === "SESSION_BUSY")
			)
				throw error;
			issues.push(
				t("session.upgradeCompatibility.sessionRecordCannotBeReadBy", {
					value: basename(directory),
					path,
				}),
			);
			continue;
		}
		if (sessions && snapshot.endpoint) {
			const name = saved?.record.name ?? key;
			if (running.get(name) !== snapshot.endpoint.pid) pending(name);
			running.delete(name);
		}
		if (!saved) continue;
		const { record: session, tabs } = saved;
		try {
			requireSessionProfile(join(directory, "profile"));
		} catch (error) {
			if (!isCommandError(error)) throw error;
			issues.push(`- ${session.name} ${error.message}`);
		}
		const tab = tabIssue(path, tabs);
		if (tab) issues.push(`- ${session.name} ${tab}`);
		for (const { id, entry } of enabledPluginSpecs(session.config)) {
			try {
				await importProductPlugin(entry, id);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				issues.push(
					t("session.upgradeCompatibility.plugin", {
						name: session.name,
						id,
						entry,
						message,
					}),
				);
			}
		}
	}
	if (issues.length) {
		throw new Refusal(
			[
				t(
					"session.upgradeCompatibility.upgradeCompatibilityCheckFailedTargetVersion",
					{ checkpointVersion, PLUGIN_API_VERSION },
				),
				...issues,
				t("session.upgradeCompatibility.pleaseRetainCurrentVersionAndSession"),
				t("session.upgradeCompatibility.whenOnlyPluginsAreIncompatibleYou"),
			].join("\n"),
		);
	}
	// Also refuse if a launch completed after the database snapshot.
	for (const name of running.keys()) pending(name);
}
