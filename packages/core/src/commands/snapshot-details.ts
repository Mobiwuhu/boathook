import { checkDriverDeadline } from "../browser/driver.ts";
import {
	type AccessibilityNode,
	isInteractive,
	isValueRole,
	type SnapshotDocument,
} from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { readFields } from "./dom-read.ts";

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

type Details = Pick<AccessibilityNode, "hint" | "url" | "expanded">;
type DetailRequest = { hint: boolean; url: boolean; expanded: boolean };

// Runs in Patchright's isolated world. Its ARIA engine stores the exact
// reference on the original element (1.66, computeAriaRef). Never infer a
// match from DOM order or names. Unavailable or ambiguous markers fall back
// to the driver's own aria-ref lookup, as do nodes in other documents.
function readDetails(
	source: Element[] | { doc: Document },
	request: { single: DetailRequest } | { batch: Record<string, DetailRequest> },
) {
	function describe(element: Element, fields: DetailRequest) {
		const data: Details = {};
		if (fields.hint) {
			const attr = (names: string[]) =>
				names.map((name) => element.getAttribute(name)?.trim()).find(Boolean);
			const image = element.querySelector("img");
			const icon =
				image?.getAttribute("alt") ??
				element.querySelector(/* i18n-technical: CSS selector */ "svg title")
					?.textContent;
			const row = element
				.closest("tr,[role=row]")
				?.querySelector("th,td,[role=cell],[role=rowheader]")
				?.textContent?.trim();
			const hint = [
				attr(["data-testid", "data-test", "data-qa", "name", "id"]),
				icon,
				row,
			]
				.map((part) => part?.trim().replace(/\s+/g, " ").slice(0, 100))
				.filter(Boolean);
			if (hint.length) data.hint = [...new Set(hint)].join(" · ");
		}
		if (fields.expanded) {
			const expanded = element.getAttribute("aria-expanded");
			if (expanded === "true" || expanded === "false")
				data.expanded = expanded === "true";
			else if (
				element.tagName === "SUMMARY" &&
				element.parentElement?.tagName === "DETAILS"
			)
				data.expanded = element.parentElement.hasAttribute("open");
		}
		if (fields.url && element.hasAttribute("href")) {
			const href = URL.parse(
				element.getAttribute("href") ?? "",
				element.baseURI,
			);
			if (href && (href.protocol === "https:" || href.protocol === "http:"))
				data.url = href.origin + href.pathname;
		}
		return data;
	}
	const result: Record<string, Details | undefined> = {};
	if (Array.isArray(source)) {
		if (source[0] && "single" in request)
			result.single = describe(source[0], request.single);
		return result;
	}
	if (!("batch" in request)) return result;
	const roots: (Document | ShadowRoot)[] = [source.doc];
	for (const root of roots) {
		for (const element of root.querySelectorAll("*")) {
			if (element.shadowRoot) roots.push(element.shadowRoot);
			const ref: unknown = Object.getOwnPropertyDescriptor(element, "_ariaRef")
				?.value?.ref;
			if (typeof ref !== "string" || !Object.hasOwn(request.batch, ref))
				continue;
			const fields = request.batch[ref];
			if (fields && element.isConnected)
				result[ref] = Object.hasOwn(result, ref)
					? undefined
					: describe(element, fields);
		}
	}
	return result;
}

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
	let jobs = nodes.flatMap((node) => {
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

	// Keep value previews in the shared sensitive-field reader. A single
	// shadow-piercing read covers the current document, including after
	// navigation when even the top-level refs can start with f<number>.
	const details = jobs.filter(
		(job) =>
			(job.hint || job.expanded || job.url) && document.contains(job.ref),
	);
	if (details.length) {
		checkDriverDeadline();
		const batch = Object.fromEntries(
			details.map(({ ref, hint, expanded, url }) => [
				ref,
				{ hint, expanded, url },
			]),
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
			job.hint = job.expanded = job.url = false;
		}
		jobs = jobs.filter(
			({ value, hint, expanded, url }) => value || hint || expanded || url,
		);
	}
	for (let start = 0; start < jobs.length; start += DESCRIBE_BATCH) {
		checkDriverDeadline();
		await Promise.all(
			jobs
				.slice(start, start + DESCRIBE_BATCH)
				.map(async ({ node, ref, value, ...fields }) => {
					const locator = page.locator(`aria-ref=${ref}`);
					if (value) {
						const [item] = await readFields(locator, {
							kind: "preview",
							limit: 300,
						});
						if (item?.value != null) node.value = item.value;
					}
					if (fields.hint || fields.expanded || fields.url) {
						const { single } = await locator.evaluateAll(
							readDetails,
							{ single: fields },
							{ isolatedContext: true },
						);
						Object.assign(node, single);
					}
				}),
		);
	}
}
