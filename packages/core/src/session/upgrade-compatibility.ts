import { basename, join } from "node:path";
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
			return `标签页检查点使用格式 ${version}，目标版本需要格式 ${checkpointVersion}（${path}）。`;
		return `标签页检查点不符合格式 ${checkpointVersion}（${path}）。`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			return `无法读取标签页检查点（${path}）。`;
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
				`- ${basename(directory)} 会话记录无法由目标版本读取（${path}）。`,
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
				issues.push(`- ${session.name} 的插件 ${id}（${entry}）。${message}`);
			}
		}
	}
	if (issues.length) {
		throw new Error(
			[
				`升级兼容性检查失败。目标版本使用标签页格式 ${checkpointVersion} 和插件 API ${PLUGIN_API_VERSION}。`,
				...issues,
				"请保留当前版本和会话资料，或在独立的状态目录和命令目录安装新版。",
				"仅有插件不兼容时，可先用旧版停用清单中的插件，升级后再安装并启用支持目标 API 的版本。",
			].join("\n"),
		);
	}
}
