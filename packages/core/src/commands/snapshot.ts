import { t } from "@boathook/i18n";
import { isCommandError } from "@boathook/plugin-sdk";
import type { Annotation } from "../artifacts/annotation.ts";
import { driverOptions } from "../browser/driver.ts";
import {
	type AccessibilityNode,
	captureSnapshot,
	type RefEntry,
	type SnapshotBaseline,
	type SnapshotDocument,
	shouldIncludeNode,
} from "../browser/refs.ts";
import { snapshotScope } from "../browser/snapshot-scope.ts";
import type { DocumentRoot, TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { type CommandSuccess, jsonResponse } from "../ipc/result.ts";
import { filterPattern } from "./pattern-filter.ts";
import { deltaReply, snapshotBaseline } from "./snapshot-delta.ts";
import { describeNodes } from "./snapshot-details.ts";
import { snapshotFields } from "./snapshot-diff.ts";

const MAX_OUTPUT_LENGTH = 10_000;
const COMPACT_ROLES = new Set([
	"generic",
	"group",
	"rowgroup",
	"none",
	"presentation",
]);

export type SnapshotView = {
	interactive?: boolean;
	selector?: string;
	depth?: number;
	compact?: boolean;
	urls?: boolean;
};

type Search = { query: string | RegExp; limit?: number };
type SearchResult = { paths: Map<AccessibilityNode, number[]>; total: number };

type SnapshotOptions = SnapshotView & {
	search?: Search;
	since?: string;
	delta?: boolean;
	observation?: { baseId?: string };
	json?: boolean;
	identity?: TabState["identity"];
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

// Search the public projection, never the raw ARIA data or form values.
// Keep driver identity and duplicate ordinals from the full view. Paths are
// coordinates for readers, never selectors or keys for binding a ref.
async function searchTree(
	nodes: AccessibilityNode[],
	{ query, limit }: Search,
	refs: Map<string, RefEntry>,
	nodeRefs: WeakMap<AccessibilityNode, string>,
) {
	const fields = ({ name, hint, url }: AccessibilityNode) => [
		name,
		...(hint ? [hint] : []),
		...(url ? [url] : []),
	];
	const all = flatten(nodes);
	const hits =
		typeof query === "string"
			? all.filter((node) =>
					fields(node).some((value) => value.toLowerCase().includes(query)),
				)
			: await filterPattern(all, query, fields, driverOptions().signal);
	const shown = new Set(hits.slice(0, limit));
	const hidden = new Set(hits.slice(shown.size));
	const paths = new Map<AccessibilityNode, number[]>();
	function select(
		branch: AccessibilityNode[],
		path: number[],
	): AccessibilityNode[] {
		return branch.filter((node, index) => {
			const here = [...path, index];
			if (shown.has(node)) paths.set(node, here);
			else {
				const ref = nodeRefs.get(node);
				if (ref) {
					refs.delete(ref);
					nodeRefs.delete(node);
				}
			}
			if (node.children) {
				const children = select(node.children, here);
				node.children = children.length ? children : undefined;
			}
			const prev = branch[index - 1],
				next = branch[index + 1];
			return (
				shown.has(node) ||
				!!node.children ||
				(!hidden.has(node) &&
					((prev && shown.has(prev)) || (next && shown.has(next))))
			);
		});
	}
	return { nodes: select(nodes, []), paths, total: hits.length };
}

function snapshotNodes(
	nodes: AccessibilityNode[],
	refs: WeakMap<AccessibilityNode, string>,
	search?: SearchResult,
) {
	return nodes.map((node): Record<string, unknown> => {
		const { children } = node;
		return {
			...snapshotFields(node),
			ref: refs.get(node),
			...(search?.paths.has(node) ? { matchPath: search.paths.get(node) } : {}),
			...(children ? { children: snapshotNodes(children, refs, search) } : {}),
		};
	});
}

function formatTree(
	nodes: AccessibilityNode[],
	refs: Map<string, RefEntry>,
	nodeRefs: WeakMap<AccessibilityNode, string>,
	header: string,
	search?: SearchResult,
) {
	const summary = (shown: number) =>
		search
			? t("commands.snapshot.matchCount", { shown, total: search.total })
			: "";
	const headerLength = header.length + summary(search?.paths.size ?? 0).length;
	let shown = 0;
	let text = "";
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
			const matched = search?.paths.has(node);
			const line = `${"  ".repeat(depth)}${matched ? "> " : ""}${ref ? `${ref} ` : ""}[${role}]${name}${duplicate}${suffix.length ? ` ${suffix.join(" ")}` : ""}${node.truncated ? t("commands.snapshot.moreChildren") : ""}\n`;
			if (
				truncated ||
				headerLength + text.length + line.length > MAX_OUTPUT_LENGTH
			) {
				truncated = true;
				if (ref) refs.delete(ref);
			} else {
				text += line;
				if (matched) shown++;
			}
			if (node.children) walk(node.children, depth + 1);
		}
	};
	walk(nodes, 0);
	return {
		truncated,
		text: (
			header +
			summary(shown) +
			text +
			(truncated
				? t("commands.snapshot.moreElementsNarrowSelectorDepthOr")
				: "")
		).trimEnd(),
	};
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
	boxes?: Map<string, Annotation["box"]>,
) {
	const scope = await snapshotScope(page, view.selector);
	// An incremental view must never request or retain form previews.
	const values = !options.delta && !options.observation;
	return {
		source: scope.source,
		boxes,
		scope: {
			...view,
			values,
			search: options.search && {
				query: options.search.query.toString(),
				regex: options.search.query instanceof RegExp,
				limit: options.search.limit,
			},
			modal: scope.modal,
			blocked: scope.blocked,
		},
		blocked: scope.blocked,
		project: (raw: AccessibilityNode[]) => project(raw, view),
		// Annotations only show role, name and ref. Never fetch hints or field values here.
		describe: boxes
			? undefined
			: (nodes: AccessibilityNode[], document: SnapshotDocument) =>
					describeNodes(
						page,
						flatten(nodes),
						{ values, urls: view.urls },
						document,
					),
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
) => Promise<CommandSuccess>;

async function annotationsFor(
	page: DocumentRoot,
	refs: Map<string, RefEntry>,
	boxes: Map<string, Annotation["box"]>,
): Promise<Annotation[]> {
	const annotations: Annotation[] = [];
	const entries = [...refs.values()];
	for (let start = 0; start < entries.length; start += 32) {
		const batch = await Promise.all(
			entries
				.slice(start, start + 32)
				.map(async ({ ref, driverRef, role, name }) => {
					const box =
						boxes.get(driverRef) ??
						(await page
							.locator(`aria-ref=${driverRef}`)
							.boundingBox(driverOptions()));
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
		const expectedNavigation = options.identity?.refs.navigation;
		const view = snapshotView(options);
		const boxes = annotate ? new Map<string, Annotation["box"]>() : undefined;
		const prepared = await prepareView(page, view, options, boxes);
		const state = options.identity?.refs;
		const previous = state?.baseline;
		// A direct read uses the latest view. An action is tied to its admitted base.
		const delta =
			options.observation ??
			(options.delta ? { baseId: previous?.id } : undefined);
		let baseline: SnapshotBaseline | undefined;
		const snapshot = options.identity && {
			tabId: options.identity.id,
			snapshotId: `s-${crypto.randomUUID()}`,
		};
		const result = await captureSnapshot(
			page,
			{
				...prepared,
				expectedNavigation,
				snapshotId: snapshot?.snapshotId,
				jsonSnapshot: !!options.json && !delta && !annotate,
			},
			async (
				title,
				nodes,
				refs,
				nodeRefs,
				version,
				verify,
			): Promise<CommandSuccess> => {
				if (annotate && snapshot && boxes) {
					return await annotate(
						await annotationsFor(page, refs, boxes),
						{ snapshotId: snapshot.snapshotId, revision: version.revision },
						verify,
					);
				}
				// Compare only with the exact revision the caller saw. A compact
				// response publishes no refs, so unseen targets cannot be used.
				if (
					options.since &&
					options.since === options.identity?.refs.snapshotId &&
					version.kind === "unchanged"
				) {
					refs.clear();
					return jsonResponse({
						...snapshot,
						...version,
						baseSnapshotId: options.since,
						refsInvalidated: true,
					});
				}
				const search = options.search
					? await searchTree(nodes, options.search, refs, nodeRefs)
					: undefined;
				const visible = search?.nodes ?? nodes;
				const blocked = prepared.blocked
					? t("commands.snapshot.blockedByModalBackgroundElementsHave")
					: "";
				const metadata = {
					...snapshot,
					title,
					view,
					...(prepared.blocked ? { blockedByModal: true } : {}),
				};
				const header = `[page] ${JSON.stringify(title)}\n\n${blocked}`;
				const formatted = options.json
					? undefined
					: formatTree(visible, refs, nodeRefs, header, search);
				const body =
					formatted?.text ?? snapshotNodes(visible, nodeRefs, search);
				if (
					snapshot &&
					!search &&
					!options.since &&
					!prepared.blocked &&
					!formatted?.truncated &&
					(delta || !flatten(visible).some((node) => node.value !== undefined))
				) {
					baseline = snapshotBaseline(
						snapshot.snapshotId,
						version.revision,
						JSON.stringify([
							expectedNavigation,
							view,
							prepared.scope.modal,
							title,
							!!options.json,
						]),
						body,
					);
					if (baseline && previous && previous.id === delta?.baseId) {
						const reply = deltaReply(
							previous,
							baseline,
							snapshot.tabId,
							!!options.json,
						);
						if (reply) return reply;
					}
				}
				if (typeof body === "string") {
					const data =
						delta && snapshot
							? /* i18n-technical: snapshot wire header */ `full r${version.revision} ${snapshot.snapshotId}\n${body}`
							: body;
					return { ok: true, data };
				}
				return jsonResponse({
					...metadata,
					kind: "full",
					revision: version.revision,
					...(search
						? {
								search: {
									total: search.total,
									shown: search.paths.size,
									truncated: search.paths.size < search.total,
								},
							}
						: {}),
					nodes: body,
				});
			},
		);
		// Publish only after captureSnapshot verified the document and committed refs.
		if (state && baseline && state.snapshotId === baseline.id)
			state.baseline = baseline;
		return result;
	} catch (error) {
		if (options.observation || isCommandError(error)) throw error;
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
