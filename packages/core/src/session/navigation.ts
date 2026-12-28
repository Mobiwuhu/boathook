import { z } from "zod";
import { newTabId } from "./name.ts";
import { type TabSnapshot, tabSnapshotSchema } from "./tab-state.ts";

export const navigationSchema = tabSnapshotSchema.safeExtend({
	requireActiveNavigation: z.boolean(),
	pluginUrl: z.string().optional(),
});

export type NavigationPlan = z.infer<typeof navigationSchema>;

// Carry the revision observed with the launch config and tab checkpoint.
export const launchPlanSchema = z.object({
	navigation: navigationSchema,
	previous: z
		.object({
			revision: z.string().min(1),
			lastUsedAt: z.iso.datetime({ precision: 3 }).nullable(),
		})
		.nullable(),
});
export type LaunchPlan = z.infer<typeof launchPlanSchema>;

export function planNavigation(
	saved: TabSnapshot | null,
	entryUrl: string | undefined,
	useEntry: boolean,
): NavigationPlan {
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
