import { basename } from "node:path";
import { t } from "@boathook/i18n";
import { isCommandError, PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import { enabledPluginSpecs } from "../config/session.ts";
import { importProductPlugin } from "../plugins/modules.ts";
import { sessionStore } from "../storage/index.ts";
import { readStoredSession, sessionDirectories } from "./store.ts";
import { tabSnapshotSchema } from "./tab-state.ts";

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

export async function assertUpgradeCompatibility(): Promise<void> {
	const issues: string[] = [];
	const directories = await sessionDirectories();
	for (const directory of directories.sort()) {
		const path = sessionStore(directory).location;
		let saved: ReturnType<typeof readStoredSession>;
		try {
			saved = readStoredSession(directory);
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
		if (!saved) continue;
		const { record: session, tabs } = saved;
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
		throw new Error(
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
}
