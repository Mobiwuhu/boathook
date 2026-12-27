import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { z } from "zod";
import { storage } from "../storage/index.ts";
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

export function parseTabSnapshot(value: unknown): TabSnapshot | null {
	if (value === null) return null;
	const snapshot = tabSnapshotSchema.safeParse(value);
	if (!snapshot.success)
		throw new CommandError(
			"SESSION_RECORD_UNREADABLE",
			t("session.store.unreadableTabs"),
			1,
		);
	return snapshot.data;
}

export function activeTabUrl(snapshot: TabSnapshot | null): string | undefined {
	return snapshot?.tabs.find(({ id }) => id === snapshot.activeTabId)?.url;
}

export function readActiveTabUrl(directory: string): string | undefined {
	const saved = storage().session(directory).read();
	return saved ? activeTabUrl(parseTabSnapshot(saved.tabs)) : undefined;
}
