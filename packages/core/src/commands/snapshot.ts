import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import type { Annotation } from "../artifacts/annotation.ts";
import {
	type AccessibilityNode,
	captureSnapshot,
	isInteractive,
	type RefEntry,
	shouldIncludeNode,
} from "../browser/refs.ts";
import {
	type SnapshotTree,
	type SnapshotView,
	viewKey,
} from "../browser/snapshot-history.ts";
import { snapshotScope } from "../browser/snapshot-scope.ts";
import type { DocumentRoot, TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { readFields } from "./dom-read.ts";
import {
	compareSnapshotTrees,
	formatSnapshotChanges,
	hasSnapshotChanges,
	snapshotFields,
	snapshotReferences,
} from "./snapshot-diff.ts";
import { readSnapshotFile } from "./snapshot-file.ts";

const MAX_OUTPUT_LENGTH = 10_000;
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
const VALUES = new Set([
	"textbox",
	"searchbox",
	"spinbutton",
	"combobox",
	"slider",
]);
const COMPACT_ROLES = new Set([
	"generic",
	"group",
	"rowgroup",
	"none",
	"presentation",
]);

type SnapshotOptions = SnapshotView & {
	delta?: boolean;
	full?: boolean;
	compare?: boolean;
	baselinePath?: string;
	remember?: boolean;
	values?: boolean;
	json?: boolean;
	identity?: TabState["identity"];
	deadline?: number;
	signal?: AbortSignal;
};

function includeNode(node: AccessibilityNode, view: SnapshotView) {
	return (
		shouldIncludeNode(node, view.interactive ? "interactive" : "default") &&
		!(view.compact && !node.name && COMPACT_ROLES.has(node.role))
	);
}

function hasVisibleDescendant(
	nodes: AccessibilityNode[],
	view: SnapshotView,
): boolean {
	return nodes.some(
		(node) =>
			includeNode(node, view) ||
			hasVisibleDescendant(node.children ?? [], view),
	);
}

function project(
	nodes: AccessibilityNode[],
	view: SnapshotView,
	depth = 0,
): AccessibilityNode[] {
	const result: AccessibilityNode[] = [];
	for (const node of nodes) {
		const children = node.children ?? [];
		if (!includeNode(node, view)) {
			result.push(...project(children, view, depth));
			continue;
		}
		if (view.depth === depth) {
			result.push({
				...node,
				children: undefined,
				...(hasVisibleDescendant(children, view) ? { truncated: true } : {}),
			});
			continue;
		}
		const next = project(children, view, depth + 1);
		result.push({ ...node, children: next.length ? next : undefined });
	}
	return result;
}

function flatten(nodes: AccessibilityNode[]) {
	const result: AccessibilityNode[] = [];
	const visit = (node: AccessibilityNode) => {
		result.push(node);
		node.children?.forEach(visit);
	};
	nodes.forEach(visit);
	return result;
}

async function describeNodes(
	page: DocumentRoot,
	nodes: AccessibilityNode[],
	{ urls, values = true, signal }: SnapshotOptions,
) {
	const counts = new Map<string, number>();
	const key = (node: AccessibilityNode) =>
		JSON.stringify([node.role, node.name]);
	for (const node of nodes)
		if (isInteractive(node.role))
			counts.set(key(node), (counts.get(key(node)) ?? 0) + 1);
	const jobs = nodes.flatMap((node) => {
		const attrs = node.attrs ?? {};
		if (CHECKABLE.has(node.role))
			node.checked =
				attrs.checked === "mixed" ? "mixed" : attrs.checked === "true";
		if (SELECTABLE.has(node.role)) node.selected = attrs.selected === "true";
		if (attrs.disabled !== undefined) node.disabled = attrs.disabled === "true";
		if (attrs.expanded !== undefined) node.expanded = attrs.expanded === "true";

		const ref = attrs.ref;
		if (!ref || !/^(?:f\d+)?e\d+$/.test(ref)) return [];
		const hint =
			isInteractive(node.role) &&
			(!node.name || (counts.get(key(node)) ?? 0) > 1);
		const expanded = EXPANDABLE.has(node.role) && node.expanded === undefined;
		const url = !!urls && node.role === "link";
		const value = values && VALUES.has(node.role);
		return hint || expanded || url || value
			? [{ node, ref, hint, expanded, url, value }]
			: [];
	});

	// The driver selectors address original nodes, including ones in nested
	// frames. Bound concurrency so repeated table controls cannot flood Chrome.
	for (let start = 0; start < jobs.length; start += 12) {
		signal?.throwIfAborted();
		await Promise.all(
			jobs.slice(start, start + 12).map(async ({ node, ref, ...fields }) => {
				const locator = page.locator(`aria-ref=${ref}`);
				if (fields.value) {
					const [item] = await readFields(locator, {
						kind: "preview",
						limit: 300,
					});
					if (item?.value != null) node.value = item.value;
				}
				if (!fields.hint && !fields.expanded && !fields.url) return;
				const data = await locator.evaluateAll(([element], fields) => {
					if (!element) return;
					const data: {
						hint?: string;
						expanded?: boolean;
						url?: string;
					} = {};
					if (fields.hint) {
						const attr = (names: string[]) =>
							names
								.map((name) => element.getAttribute(name)?.trim())
								.find(Boolean);
						const image = element.querySelector("img");
						const icon =
							image?.getAttribute("alt") ??
							element.querySelector("svg title")?.textContent;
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
						if (
							href &&
							(href.protocol === "https:" || href.protocol === "http:")
						)
							data.url = href.origin + href.pathname;
					}
					return data;
				}, fields);
				Object.assign(node, data);
			}),
		);
	}
}

function snapshotNodes(
	nodes: AccessibilityNode[],
	refs: WeakMap<AccessibilityNode, string>,
) {
	return nodes.map((node): Record<string, unknown> => {
		const { children } = node;
		return {
			...snapshotFields(node),
			ref: refs.get(node),
			...(children ? { children: snapshotNodes(children, refs) } : {}),
		};
	});
}

function formatTree(
	nodes: AccessibilityNode[],
	refs: Map<string, RefEntry>,
	nodeRefs: WeakMap<AccessibilityNode, string>,
	header: string,
): string {
	let text = header;
	let truncated = false;
	const walk = (branch: AccessibilityNode[], depth: number) => {
		for (const node of branch) {
			const ref = nodeRefs.get(node);
			const entry = ref ? refs.get(ref) : undefined;
			const duplicate =
				entry && entry.totalMatches > 1
					? ` (${entry.nthMatch + 1} of ${entry.totalMatches})`
					: "";
			const role = node.level ? `${node.role}, level=${node.level}` : node.role;
			const states = [
				"checked",
				"selected",
				"disabled",
				"expanded",
				"value",
				"hint",
				"url",
			] as const;
			const suffix = states.flatMap((field) =>
				node[field] === undefined
					? []
					: [`${field}=${JSON.stringify(node[field])}`],
			);
			const name = node.name ? ` ${JSON.stringify(node.name)}` : "";
			const line = `${"  ".repeat(depth)}${ref ? `${ref} ` : ""}[${role}]${name}${duplicate}${suffix.length ? ` ${suffix.join(" ")}` : ""}${node.truncated ? " [more children]" : ""}\n`;
			if (truncated || text.length + line.length > MAX_OUTPUT_LENGTH) {
				truncated = true;
				if (ref) refs.delete(ref);
			} else text += line;
			if (node.children) walk(node.children, depth + 1);
		}
	};
	walk(nodes, 0);
	return (
		text +
		(truncated
			? "[... more elements. Narrow with --selector, --depth, or -i, or use --json.]\n"
			: "")
	).trimEnd();
}

function snapshotView({
	interactive,
	selector,
	depth,
	compact,
	urls,
}: SnapshotOptions): SnapshotView {
	return { interactive, selector, depth, compact, urls };
}

async function prepareView(
	page: DocumentRoot,
	view: SnapshotView,
	options: SnapshotOptions,
) {
	const scope = await snapshotScope(
		page,
		view.selector,
		browserTimeout(options.deadline),
	);
	return {
		source: scope.source,
		timeout: browserTimeout(options.deadline),
		scope: {
			...view,
			values: options.values,
			modal: scope.modal,
			blocked: scope.blocked,
		},
		blocked: scope.blocked,
		project: async (raw: AccessibilityNode[]) => {
			const nodes = project(raw, view);
			await describeNodes(page, flatten(nodes), {
				...options,
				urls: view.urls,
			});
			return nodes;
		},
	};
}

export async function readSnapshotTree(
	page: DocumentRoot,
	options: SnapshotOptions = {},
) {
	const prepared = await prepareView(page, snapshotView(options), options);
	return captureSnapshot(
		page,
		{ ...prepared, publish: false },
		(title, nodes) => ({ title, nodes }),
	);
}

type AnnotationRenderer = (
	annotations: Annotation[],
	version: { snapshotId: string; revision: number },
	verify: () => Promise<void>,
) => Promise<{ response: Response; publish: boolean }>;

async function annotationsFor(
	page: DocumentRoot,
	refs: Map<string, RefEntry>,
	timeout: () => number,
): Promise<Annotation[]> {
	const annotations: Annotation[] = [];
	const entries = [...refs.values()];
	for (let start = 0; start < entries.length; start += 32) {
		const batch = await Promise.all(
			entries
				.slice(start, start + 32)
				.map(async ({ ref, driverRef, role, name }) => {
					const box = await page
						.locator(`aria-ref=${driverRef}`)
						.boundingBox({ timeout: timeout() });
					return box && { ref, role, name, box, number: Number(ref.slice(2)) };
				}),
		);
		annotations.push(...batch.filter((annotation) => annotation !== null));
	}
	return annotations;
}

export async function handleSnapshot(
	page: DocumentRoot,
	options: SnapshotOptions = {},
	annotate?: AnnotationRenderer,
): Promise<Response> {
	try {
		const state = options.identity?.refs;
		const history = options.remember !== false ? state?.history : undefined;
		const expectedNavigation = state?.navigation;
		let view = snapshotView(options);
		let baseline:
			| (SnapshotTree & { view: SnapshotView; revision?: number })
			| undefined =
			options.delta && !options.full
				? await history?.find(page, view)
				: undefined;
		if (options.compare) {
			baseline = options.baselinePath
				? await readSnapshotFile(options.baselinePath)
				: await history?.find(page);
			if (!baseline)
				throw new CommandError(
					"NO_BASELINE",
					"Take a snapshot of this document or pass --baseline FILE.",
					2,
				);
			const requested = Object.fromEntries(
				Object.entries(view).filter(([, value]) => value !== undefined),
			);
			view = { ...baseline.view, ...requested };
			if (viewKey(view) !== viewKey(baseline.view))
				throw new CommandError(
					"BASELINE_MISMATCH",
					"Take a snapshot with the requested options before comparing it.",
					2,
				);
		}
		const prepared = await prepareView(page, view, options);
		const snapshot = options.identity && {
			tabId: options.identity.id,
			snapshotId: `s-${crypto.randomUUID()}`,
		};
		let publish = true;
		const response = await captureSnapshot(
			page,
			{
				...prepared,
				publish: annotate && (() => publish),
				expectedNavigation,
				store:
					history &&
					((capture) => history.store({ ...capture, root: page, view })),
			},
			async (
				title,
				nodes,
				refs,
				nodeRefs,
				version,
				verify,
			): Promise<Response> => {
				if (annotate && snapshot) {
					const result = await annotate(
						await annotationsFor(page, refs, () =>
							browserTimeout(options.deadline),
						),
						{ snapshotId: snapshot.snapshotId, revision: version.revision },
						verify,
					);
					publish = result.publish;
					return result.response;
				}
				const blocked = prepared.blocked
					? "[Blocked by modal. Background elements have no refs.]\n"
					: "";
				const metadata = {
					...snapshot,
					title,
					view,
					...(prepared.blocked ? { blockedByModal: true } : {}),
				};
				const header = `[page] ${JSON.stringify(title)}\n\n${blocked}`;
				if (baseline) {
					const changes = compareSnapshotTrees(
						baseline,
						{ title, nodes },
						{ sameDocument: !options.baselinePath, refs: nodeRefs },
					);
					if (options.json)
						return jsonResponse({
							...metadata,
							kind: hasSnapshotChanges(changes) ? "delta" : "unchanged",
							revision: version.revision,
							...(options.baselinePath
								? { baseline: "file" }
								: { baseRevision: baseline.revision }),
							...changes,
							refs: snapshotReferences(nodes, nodeRefs),
						});
					const displayed = new Set<string>();
					const data = formatSnapshotChanges(changes, header, displayed);
					for (const ref of refs.keys())
						if (!displayed.has(ref)) refs.delete(ref);
					return { ok: true, data };
				}
				const noBaseline = options.delta && !options.full;
				if (options.json)
					return jsonResponse({
						...metadata,
						...(options.remember === false
							? version
							: { kind: "full", revision: version.revision }),
						...(noBaseline ? { reason: "no_baseline" } : {}),
						nodes: snapshotNodes(nodes, nodeRefs),
					});
				return {
					ok: true,
					data: formatTree(
						nodes,
						refs,
						nodeRefs,
						header + (noBaseline ? "[No baseline. Full snapshot.]\n" : ""),
					),
				};
			},
		);
		if (options.identity && response.ok && publish)
			options.identity.snapshotId = snapshot?.snapshotId;
		return response;
	} catch (error) {
		if (isCommandError(error)) throw error;
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
