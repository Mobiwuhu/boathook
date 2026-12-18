import { basename, join } from "node:path";
import { t } from "@boathook/i18n";
import { PLUGIN_API_VERSION } from "@boathook/plugin-sdk";
import { enabledPluginSpecs } from "../config/session.ts";
import { importProductPlugin } from "../plugins/modules.ts";
import { stateRoot } from "../storage/paths.ts";
import { listDirectories, readSession } from "./store.ts";
import { tabSnapshotSchema } from "./tab-state.ts";

const checkpointVersion = tabSnapshotSchema.shape.version.value;

async function tabIssue(path: string): Promise<string | undefined> {
	try {
		const snapshot: unknown = await Bun.file(path).json();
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
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			return t("session.upgradeCompatibility.cannotReadTabCheckpoint", {
				path,
			});
	}
}

export async function assertUpgradeCompatibility(): Promise<void> {
	const issues: string[] = [];
	const directories = await listDirectories(join(stateRoot(), "sessions"));
	for (const directory of directories.sort()) {
		const path = join(directory, "session.json");
		const session = await readSession(path).catch(() => undefined);
		if (session === undefined) {
			issues.push(
				t("session.upgradeCompatibility.sessionRecordCannotBeReadBy", {
					value: basename(directory),
					path,
				}),
			);
			continue;
		}
		if (!session) continue;
		const tab = await tabIssue(join(directory, "tabs.json"));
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
