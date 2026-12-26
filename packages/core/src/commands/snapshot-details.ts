import { checkDriverDeadline } from "../browser/driver.ts";
import {
	type AccessibilityNode,
	isInteractive,
	isValueRole,
	type SnapshotDocument,
} from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { readDetails } from "./dom-fields.ts";

const CHECKABLE = new Set([
	"checkbox",
	"radio",
	"switch",
	"menuitemcheckbox",
	"menuitemradio",
]);
const SELECTABLE = new Set(["option", "tab", "treeitem"]);
const EXPANDABLE = new Set([
	"button",
	"link",
	"combobox",
	"menuitem",
	"treeitem",
]);
const DESCRIBE_BATCH = 12;

export async function describeNodes(
	page: DocumentRoot,
	nodes: AccessibilityNode[],
	{ urls, values = true }: { urls?: boolean; values?: boolean },
	document: SnapshotDocument,
) {
	const counts = new Map<string, number>();
	const key = (node: AccessibilityNode) =>
		JSON.stringify([node.role, node.name]);
	for (const node of nodes)
		if (isInteractive(node.role))
			counts.set(key(node), (counts.get(key(node)) ?? 0) + 1);
	const jobs = nodes.flatMap((node) => {
		if (CHECKABLE.has(node.role)) node.checked ??= false;
		if (SELECTABLE.has(node.role)) node.selected ??= false;
		const ref = node.driverRef;
		if (!ref) return [];
		const hint =
			isInteractive(node.role) &&
			(!node.name || (counts.get(key(node)) ?? 0) > 1);
		const expanded = EXPANDABLE.has(node.role) && node.expanded === undefined;
		const url = !!urls && node.role === "link";
		const value = values && isValueRole(node.role);
		return hint || expanded || url || value
			? [{ node, ref, hint, expanded, url, value }]
			: [];
	});

	// Only unresolved or cross-document refs require individual driver lookups.
	const details = jobs.filter(({ ref }) => document.contains(ref));
	const pending = new Set(jobs);
	if (details.length) {
		checkDriverDeadline();
		const batch = Object.fromEntries(
			details.map(({ ref, node: _, ...fields }) => [ref, fields]),
		);
		const result = await document.handle.evaluate(
			readDetails,
			{ batch },
			{ isolatedContext: true },
		);
		for (const job of details) {
			const data = result[job.ref];
			if (!data) continue;
			Object.assign(job.node, data);
			pending.delete(job);
		}
	}
	const remaining = Array.from(pending);
	for (let start = 0; start < remaining.length; start += DESCRIBE_BATCH) {
		checkDriverDeadline();
		await Promise.all(
			remaining
				.slice(start, start + DESCRIBE_BATCH)
				.map(async ({ node, ref, ...fields }) => {
					const { single } = await page
						.locator(`aria-ref=${ref}`)
						.evaluateAll(
							readDetails,
							{ single: fields },
							{ isolatedContext: true },
						);
					Object.assign(node, single);
				}),
		);
	}
}
