import { copyFileSync } from "node:fs";
import { z } from "incur";
import { newTabId } from "./name.ts";
import { readTabSnapshot, tabSnapshotSchema } from "./tab-state.ts";

export const navigationSchema = tabSnapshotSchema.safeExtend({
	requireActiveNavigation: z.boolean(),
	pluginUrl: z.string().optional(),
});

export type NavigationPlan = z.infer<typeof navigationSchema>;

export function planNavigation(
	statePath: string,
	entryUrl: string | undefined,
	useEntry: boolean,
): NavigationPlan {
	const saved = readTabSnapshot(statePath, () =>
		copyFileSync(statePath, `${statePath}.corrupt-${Date.now()}`),
	);
	if (saved && saved.tabs.length === 0 && !useEntry)
		return { ...saved, requireActiveNavigation: false, pluginUrl: entryUrl };
	const activeTab = saved?.tabs.find(({ id }) => id === saved.activeTabId);
	const activeTabId = activeTab?.id ?? newTabId();
	const activeUrl =
		(useEntry ? entryUrl : undefined) ??
		activeTab?.url ??
		entryUrl ??
		"about:blank";
	const tabs =
		activeTab && saved
			? saved.tabs.map((tab) =>
					tab === activeTab ? { ...tab, url: activeUrl } : tab,
				)
			: [{ id: activeTabId, url: activeUrl }];
	return {
		version: 2,
		tabs,
		activeTabId,
		requireActiveNavigation: useEntry || !activeTab,
		pluginUrl: URL.parse(activeUrl)?.hostname ? activeUrl : entryUrl,
	};
}
