import { copyFileSync, readFileSync } from "node:fs";
import { z } from "incur";
import { profileNameSchema } from "./name.ts";

export const DEFAULT_SPACE = "default";

const tabGroupSchema = z
	.object({
		activeTabIndex: z.number().int().nonnegative(),
		tabs: z.array(z.object({ url: z.string(), id: z.string().optional() })),
	})
	.refine(
		({ activeTabIndex, tabs }) => activeTabIndex < Math.max(1, tabs.length),
	);

export const tabGroupsSchema = tabGroupSchema
	.safeExtend({
		activeSpace: profileNameSchema.default(DEFAULT_SPACE),
		spaces: z
			.array(tabGroupSchema.safeExtend({ name: profileNameSchema }))
			.default([]),
	})
	.refine(({ activeSpace, spaces }) => {
		const names = new Set([DEFAULT_SPACE, ...spaces.map(({ name }) => name)]);
		return names.size === spaces.length + 1 && names.has(activeSpace);
	});

const tabsSchema = tabGroupsSchema.safeExtend({ version: z.literal(1) });

type TabGroups = z.infer<typeof tabGroupsSchema>;
export type TabGroupSnapshot = z.infer<typeof tabGroupSchema>;
export type TabSnapshot = z.infer<typeof tabsSchema>;

export function selectedTabGroup(state: TabGroups): TabGroupSnapshot {
	return state.spaces.find(({ name }) => name === state.activeSpace) ?? state;
}

export function readTabSnapshot(path: string): TabSnapshot | null {
	try {
		return tabsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			try {
				copyFileSync(path, `${path}.corrupt-${Date.now()}`);
			} catch {
				// Best effort when the damaged state cannot be read.
			}
		}
		return null;
	}
}

export function readActiveTabUrl(path: string): string | undefined {
	const snapshot = readTabSnapshot(path);
	if (!snapshot) return undefined;
	const { tabs, activeTabIndex } = selectedTabGroup(snapshot);
	return tabs[activeTabIndex]?.url;
}
