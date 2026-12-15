import { CommandError } from "@boathook/plugin-sdk";
import { z } from "incur";
import type { AccessibilityNode } from "../browser/refs.ts";

const MAX_FILE_BYTES = 1024 * 1024;
const nodes: z.ZodType<AccessibilityNode> = z.object({
	role: z.string().min(1),
	name: z.string(),
	level: z.number().optional(),
	value: z.string().optional(),
	checked: z.union([z.boolean(), z.literal("mixed")]).optional(),
	selected: z.boolean().optional(),
	disabled: z.boolean().optional(),
	expanded: z.boolean().optional(),
	hint: z.string().optional(),
	url: z.string().optional(),
	truncated: z.boolean().optional(),
	children: z.lazy(() => z.array(nodes)).optional(),
});
const snapshot = z.object({
	kind: z.literal("full"),
	title: z.string(),
	view: z.object({
		interactive: z.boolean().optional(),
		selector: z.string().min(1).optional(),
		depth: z.int().nonnegative().optional(),
		compact: z.boolean().optional(),
		urls: z.boolean().optional(),
	}),
	nodes: z.array(nodes),
});

export async function readSnapshotFile(path: string) {
	const file = Bun.file(path);
	if (!(await file.exists()))
		throw new CommandError(
			"FILE_NOT_FOUND",
			"Snapshot baseline file does not exist.",
			2,
		);
	try {
		if (file.size <= MAX_FILE_BYTES) {
			const raw = await file.slice(0, MAX_FILE_BYTES + 1).text();
			if (Buffer.byteLength(raw) <= MAX_FILE_BYTES) {
				const value = JSON.parse(raw);
				const parsed = snapshot.safeParse(value?.data ?? value);
				if (parsed.success) return parsed.data;
			}
		}
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			throw new CommandError(
				"FILE_NOT_FOUND",
				"Snapshot baseline file does not exist.",
				2,
			);
	}
	throw new CommandError(
		"INVALID_BASELINE",
		"Save a full JSON snapshot with --json snapshot --full. The baseline file limit is 1 MiB.",
		2,
	);
}
