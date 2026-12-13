import { copyFileSync, readFileSync } from "node:fs";
import { z } from "incur";
import { tabNameSchema } from "./name.ts";

const savedTabSchema = z.object({
	id: z.string().regex(/^t-[A-Za-z0-9-]+$/),
	name: tabNameSchema.optional(),
	url: z.string(),
});

export const tabSnapshotSchema = z
	.object({
		version: z.literal(2),
		activeTabId: z.string().optional(),
		tabs: z.array(savedTabSchema),
	})
	.refine(({ activeTabId, tabs }) => {
		const ids = new Set(tabs.map(({ id }) => id));
		const names = tabs.flatMap(({ name }) =>
			name === undefined ? [] : [name],
		);
		return (
			ids.size === tabs.length &&
			new Set(names).size === names.length &&
			(tabs.length
				? activeTabId !== undefined && ids.has(activeTabId)
				: activeTabId === undefined)
		);
	});

export type SavedTab = z.infer<typeof savedTabSchema>;
export type TabSnapshot = z.infer<typeof tabSnapshotSchema>;

export function readTabSnapshot(path: string): TabSnapshot | null {
	try {
		return tabSnapshotSchema.parse(JSON.parse(readFileSync(path, "utf8")));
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
	return snapshot?.tabs.find(({ id }) => id === snapshot.activeTabId)?.url;
}
