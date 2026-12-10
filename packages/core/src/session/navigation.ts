import { z } from "incur";
import {
	DEFAULT_SPACE,
	readTabSnapshot,
	selectedTabGroup,
	tabGroupsSchema,
} from "./tab-state.ts";

export const navigationSchema = tabGroupsSchema
	.safeExtend({
		requireActiveNavigation: z.boolean(),
		pluginUrl: z.string().optional(),
	})
	.refine((state) => selectedTabGroup(state).tabs.length > 0);

export type NavigationPlan = z.infer<typeof navigationSchema>;

export function planNavigation(
	statePath: string,
	entryUrl: string | undefined,
	useEntry: boolean,
): NavigationPlan {
	const saved = readTabSnapshot(statePath) ?? {
		activeSpace: DEFAULT_SPACE,
		activeTabIndex: 0,
		tabs: [],
		spaces: [],
	};
	const { tabs, activeTabIndex } = selectedTabGroup(saved);
	const activeTab = tabs[activeTabIndex];
	const activeUrl =
		(useEntry ? entryUrl : undefined) ??
		activeTab?.url ??
		entryUrl ??
		"about:blank";
	tabs[activeTabIndex] = { ...activeTab, url: activeUrl };
	return {
		...saved,
		requireActiveNavigation: useEntry || !activeTab,
		pluginUrl: URL.parse(activeUrl)?.hostname ? activeUrl : entryUrl,
	};
}
