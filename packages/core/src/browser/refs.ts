import { t } from "@boathook/i18n";
/**
 * Ref registry — assignment, storage, resolution, and staleness tracking.
 *
 * Maps short identifiers (@e1, @e2, ...) to accessibility tree nodes,
 * allowing interaction commands to target elements without CSS selectors.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { CommandError } from "@boathook/plugin-sdk";
import type { Locator } from "playwright";
import { driverCall } from "../runtime/timeout.ts";
import {
	type DocumentHandle,
	releaseDocuments,
	requireLiveDocument,
	sameDocument,
} from "./document.ts";
import type { DocumentRoot } from "./tabs.ts";

export type AccessibilityNode = {
	role: string;
	name: string;
	children?: AccessibilityNode[];
	level?: number;
	value?: string;
	hint?: string;
	url?: string;
	checked?: boolean | "mixed";
	selected?: boolean;
	disabled?: boolean;
	expanded?: boolean;
	truncated?: boolean;
	/** Extra attributes from the aria snapshot (e.g., "selected", "placeholder") */
	attrs?: Record<string, string>;
};

export type RefEntry = {
	ref: string;
	driverRef: string;
	role: string;
	name: string;
	nthMatch: number;
	totalMatches: number;
};

export type SnapshotMode = "default" | "interactive";

const INTERACTIVE_ROLES = new Set([
	"link",
	"button",
	"textbox",
	"searchbox",
	"combobox",
	"listbox",
	"checkbox",
	"radio",
	"slider",
	"spinbutton",
	"switch",
	"menuitem",
	"menuitemcheckbox",
	"menuitemradio",
	"treeitem",
	"option",
	"tab",
]);

const INTERACTIVE_CONTEXT = new Set([
	"heading",
	"dialog",
	"alertdialog",
	"alert",
	"status",
]);

export type RefState = {
	snapshotId?: string;
	entries: Map<string, RefEntry>;
	documents: DocumentHandle[];
	generation: number;
	signature?: bigint;
	navigation: number;
	verified: number;
	stale: boolean;
};

export function createRefState(): RefState {
	return {
		entries: new Map(),
		documents: [],
		generation: 0,
		navigation: 0,
		verified: 0,
		stale: false,
	};
}

const defaultRefs = createRefState();
const staleRefsMessage = () => t("browser.refs.refsAreStaleAfterNavigationOr");
const scopedRefs = new AsyncLocalStorage<{
	state: RefState;
	signal?: AbortSignal;
}>();
let nextRef = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;

function refState(): RefState {
	return scopedRefs.getStore()?.state ?? defaultRefs;
}

export function withRefState<T>(
	state: RefState,
	run: () => T,
	signal?: AbortSignal,
): T {
	return scopedRefs.run({ state, signal }, run);
}

// A navigation event includes history.pushState and fragment changes. Verify
// actual document handles on the next admission, under the tab's execution lock.
export async function verifyDocuments(
	state: RefState,
	signal = scopedRefs.getStore()?.signal,
): Promise<boolean> {
	const revision = state.navigation;
	if (state.verified === revision || !state.documents.length)
		return !state.stale;
	const live = await driverCall(signal, () =>
		Promise.all(state.documents.map(sameDocument)),
	);
	if (!live.every(Boolean) || revision !== state.navigation) {
		clearRefs(state);
		markStale(state);
		return false;
	}
	state.verified = revision;
	return true;
}

export function isInteractive(role: string): boolean {
	return INTERACTIVE_ROLES.has(role);
}

/**
 * Parse Playwright's ariaSnapshot YAML-like output into AccessibilityNode tree.
 *
 * Format:
 *   - role "name" [attrs]: text content
 *     - child role "name"
 */
export function parseAriaSnapshot(snapshot: string): AccessibilityNode[] {
	const lines = snapshot.split("\n");
	const root: AccessibilityNode[] = [];
	const stack: { node: AccessibilityNode; indent: number }[] = [];

	for (const line of lines) {
		if (line.trim() === "") continue;

		// Measure indent (number of leading spaces before the "- ")
		const leadingSpace = line.match(/^(\s*)-\s/)?.[1];
		if (leadingSpace === undefined) continue;

		const indent = leadingSpace.length;
		const content = line
			.slice(indent + 2)
			.replace(/^'((?:[^']|'')*)'(?=:|$)/, (_, key: string) =>
				key.replaceAll("''", "'"),
			);

		const node = parseLine(content);
		if (!node) continue;

		// Find parent based on indent level
		let parentEntry = stack.at(-1);
		while (parentEntry && parentEntry.indent >= indent) {
			stack.pop();
			parentEntry = stack.at(-1);
		}

		if (!parentEntry) {
			root.push(node);
		} else {
			const parent = parentEntry.node;
			if (!parent.children) parent.children = [];
			parent.children.push(node);
		}

		stack.push({ node, indent });
	}

	return root;
}

function parseLine(content: string): AccessibilityNode | null {
	// Skip /url, /placeholder etc. metadata lines
	if (content.startsWith("/")) return null;

	// Pattern: role "name" [attrs]: extra text
	// or: role: text content
	// or: role "name" [attrs]
	// or: role "name"
	const match = content.match(
		/^([\w-]+)(?:\s+"((?:[^"\\]|\\.)*)")?((?:\s+\[[^\]]*\])*)(?::\s*(.*))?$/,
	);
	if (!match) return null;

	const role = match[1];
	if (!role) return null;
	let name = (match[2] ?? "").replace(/\\(["\\])/g, "$1");
	const attrStr = match[3]?.replace(/[[\]]/g, " ").trim();
	const trailingText = match[4]?.trim() ?? "";

	// If no quoted name but has trailing text, use trailing text as name
	// AI-mode textboxes append their current value even for passwords. A
	// missing label never turns a field value into an accessible name.
	if (
		!name &&
		trailingText &&
		!["textbox", "searchbox", "spinbutton", "combobox"].includes(role)
	) {
		// Remove surrounding quotes if present
		name = trailingText.replace(/^"(.*)"$/, "$1");
	}

	const attrs: Record<string, string> = {};
	if (attrStr) {
		for (const part of attrStr.split(/\s+/)) {
			const eqIdx = part.indexOf("=");
			if (eqIdx >= 0) {
				attrs[part.slice(0, eqIdx)] = part.slice(eqIdx + 1);
			} else {
				attrs[part] = "true";
			}
		}
	}

	const node: AccessibilityNode = { role, name, attrs };

	if (attrs.level) {
		node.level = Number.parseInt(attrs.level, 10);
	}

	return node;
}

export function shouldIncludeNode(node: AccessibilityNode, mode: SnapshotMode) {
	return (
		mode === "default" ||
		isInteractive(node.role) ||
		INTERACTIVE_CONTEXT.has(node.role)
	);
}

/**
 * Assign refs to the displayed, driver-linked nodes.
 * Build the new index off to the side. Only driver-linked nodes are actionable.
 */
export function indexRefs(
	tree: AccessibilityNode | AccessibilityNode[],
	mode: SnapshotMode,
	nodeRefs?: WeakMap<AccessibilityNode, string>,
): Map<string, RefEntry> {
	const newRefs = new Map<string, RefEntry>();
	const entries: AccessibilityNode[] = [];

	const nodes = Array.isArray(tree) ? tree : (tree.children ?? [tree]);

	// Collect eligible nodes in display order
	function walk(node: AccessibilityNode): void {
		if (
			shouldIncludeNode(node, mode) &&
			(node.name || isInteractive(node.role)) &&
			/^(?:f\d+)?e\d+$/.test(node.attrs?.ref ?? "")
		) {
			entries.push(node);
		}
		if (node.children) {
			for (const child of node.children) {
				walk(child);
			}
		}
	}

	for (const node of nodes) {
		walk(node);
	}

	// Count duplicates for each role+name pair
	const counts = new Map<string, number>();
	for (const entry of entries) {
		const key = `${entry.role}::${entry.name}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}

	// Assign refs with duplicate tracking
	const seen = new Map<string, number>();
	const scoped = scopedRefs.getStore();

	for (const entry of entries) {
		const key = `${entry.role}::${entry.name}`;
		const nthMatch = seen.get(key) ?? 0;
		seen.set(key, nthMatch + 1);

		const ref = `@e${scoped ? ++nextRef : newRefs.size + 1}`;
		nodeRefs?.set(entry, ref);
		newRefs.set(ref, {
			ref,
			driverRef: entry.attrs?.ref as string,
			role: entry.role,
			name: entry.name,
			nthMatch,
			totalMatches: counts.get(key) ?? 1,
		});
	}

	return newRefs;
}

export function publishRefs(
	entries: Map<string, RefEntry>,
	documents: DocumentHandle[],
	snapshotId?: string,
) {
	const state = refState();
	state.snapshotId = snapshotId;
	releaseDocuments(state.documents);
	state.entries = entries;
	state.documents = documents;
	state.generation++;
	state.verified = state.navigation;
	state.stale = false;
}

// Capture a document handle per participating frame, never one per element.
// Delay publication until the title, tree, bindings and response are complete.
export async function captureSnapshot<T>(
	root: DocumentRoot,
	options: {
		source: Locator;
		timeout: number;
		scope: unknown;
		publish?: false;
		snapshotId?: string;
		expectedNavigation?: number;
		blocked: boolean;
		project: (nodes: AccessibilityNode[]) => Promise<AccessibilityNode[]>;
	},
	render: (
		title: string,
		nodes: AccessibilityNode[],
		refs: Map<string, RefEntry>,
		nodeRefs: WeakMap<AccessibilityNode, string>,
		version: {
			revision: number;
			kind: "full" | "unchanged";
			baseRevision?: number;
		},
		verify: () => Promise<void>,
	) => T | Promise<T>,
): Promise<T> {
	const state = refState();
	const revision = options.expectedNavigation ?? state.navigation;
	const documents: DocumentHandle[] = [];
	let replacing = false;
	try {
		if (state.navigation !== revision)
			throw new Error(
				t("browser.refs.documentChangedDuringSnapshotRunSnapshot"),
			);
		// A plain object avoids Chrome adopting Document handles into a new realm.
		const rootDocument = await root.evaluateHandle(() => ({ doc: document }));
		documents.push(rootDocument);
		// AI snapshots replace the driver's lookup table even when a later
		// operation (projection, title, annotation or cancellation) fails.
		replacing = options.publish !== false;
		const raw = await options.source.ariaSnapshot({
			mode: "ai",
			timeout: options.timeout,
		});
		const parsed = parseAriaSnapshot(raw);
		const nodes = await options.project(parsed);
		const nodeRefs = new WeakMap<AccessibilityNode, string>();
		const refs =
			options.blocked || options.publish === false
				? new Map<string, RefEntry>()
				: indexRefs(nodes, "default", nodeRefs);
		const seenFrames = new Set<string>();
		for (const { driverRef } of refs.values()) {
			const frame = driverRef.match(/^f\d+/)?.[0];
			if (frame && !seenFrames.has(frame)) seenFrames.add(frame);
			else continue;
			const element = await root
				.locator(`aria-ref=${driverRef}`)
				.elementHandle({ timeout: Math.min(1500, options.timeout) });
			if (!element)
				throw new Error(t("browser.refs.childFrameChangedDuringSnapshotRun"));
			try {
				documents.push(
					await element.evaluateHandle((el) => ({ doc: el.ownerDocument })),
				);
			} finally {
				await element.dispose();
			}
		}
		const title = await root.title();
		if (options.publish === false && !(await sameDocument(rootDocument)))
			throw new Error(
				t("browser.refs.documentChangedDuringSnapshotRunSnapshot"),
			);
		if (state.navigation !== revision)
			throw new Error(
				t("browser.refs.documentChangedDuringSnapshotRunSnapshot"),
			);
		scopedRefs.getStore()?.signal?.throwIfAborted();
		// The signature covers this view, without holding a copy of its contents.
		const signature = Bun.hash.wyhash(
			JSON.stringify(
				[
					options.scope,
					title,
					Bun.hash
						.wyhash(raw.replace(/ (?:\[active\] )?\[ref=(?:f\d+)?e\d+\]/g, ""))
						.toString(),
					nodes,
				],
				(key, value) => (key === "attrs" ? undefined : value),
			),
		);
		const verify = async () => {
			const live = await Promise.all(documents.map(sameDocument));
			scopedRefs.getStore()?.signal?.throwIfAborted();
			if (state.navigation !== revision || !live.every(Boolean))
				throw new Error(
					t("browser.refs.documentChangedDuringScreenshotAnnotation"),
				);
		};
		const value = await render(
			title,
			nodes,
			refs,
			nodeRefs,
			{
				revision: state.generation + 1,
				...(signature === state.signature
					? { kind: "unchanged", baseRevision: state.generation }
					: { kind: "full" }),
			},
			verify,
		);
		if (state.navigation !== revision)
			throw new Error(
				t("browser.refs.documentChangedDuringSnapshotRunSnapshot"),
			);
		scopedRefs.getStore()?.signal?.throwIfAborted();
		if (replacing) {
			publishRefs(refs, documents, options.snapshotId);
			state.signature = signature;
		} else releaseDocuments(documents);
		return value;
	} catch (error) {
		releaseDocuments(documents);
		if (replacing) {
			clearRefs(state);
			markStale(state);
		}
		throw error;
	}
}

/**
 * Resolve a ref string to its entry, or return an error.
 */
export function resolveRef(ref: string): RefEntry | { error: string } {
	const state = refState();
	if (state.stale) {
		return { error: staleRefsMessage() };
	}

	const entry = state.entries.get(ref);
	if (!entry) {
		return {
			error: t("browser.refs.unknownRefRunSessionNameSnapshot", { ref }),
		};
	}

	return entry;
}

export function getRefs(): Map<string, RefEntry> {
	return refState().entries;
}

export function getRefsGeneration(): number {
	return refState().generation;
}

export function isStale(): boolean {
	return refState().stale;
}

export function markStale(state = refState()): void {
	state.snapshotId = undefined;
	state.stale = true;
}

export function refLocator(page: DocumentRoot, resolved: RefEntry) {
	return page.locator(`aria-ref=${resolved.driverRef}`);
}

/**
 * Resolve a selector-or-ref string to a Playwright Locator.
 * If the string starts with @, resolve via the ref registry.
 * Otherwise, treat it as a CSS selector via page.locator().
 */
export function resolveLocator(
	page: DocumentRoot,
	selectorOrRef: string,
): { locator: Locator } | { error: string } {
	if (!selectorOrRef.startsWith("@")) {
		return { locator: page.locator(selectorOrRef) };
	}

	const resolved = resolveRef(selectorOrRef);
	if ("error" in resolved) {
		return resolved;
	}

	return { locator: refLocator(page, resolved) };
}

export function targetLocator(page: DocumentRoot, target: string): Locator {
	const resolved = resolveLocator(page, target);
	if ("error" in resolved)
		throw new CommandError("STALE_REF", resolved.error, 2);
	return resolved.locator;
}

export function requireAttachedRef(count: number): void {
	if (count === 0)
		throw new CommandError(
			"STALE_REF",
			t("browser.refs.originalNodeGoneDetachedOrReplaced"),
			2,
		);
}

export async function requireCurrentRefs(): Promise<void> {
	if (!(await verifyDocuments(refState())))
		throw new CommandError("STALE_REF", staleRefsMessage(), 2);
}

export function clearRefs(state = refState()): void {
	releaseDocuments(state.documents);
	state.snapshotId = undefined;
	state.documents = [];
	state.signature = undefined;
	state.entries = new Map();
	state.stale = false;
}

// Selectors describe a set (possibly empty). A ref denotes one already-bound
// node and must never silently turn into an empty set or a new CSS search.
export function validateMatches(
	root: DocumentRoot,
	target: string,
	count: number,
) {
	requireLiveDocument(root);
	if (target.startsWith("@")) requireAttachedRef(count);
}
export async function targetMatches(root: DocumentRoot, target: string) {
	const locator = targetLocator(root, target);
	const count = await locator.count();
	validateMatches(root, target, count);
	return { locator, count };
}

export async function singleElement(
	root: DocumentRoot,
	selector: string,
): Promise<Locator> {
	const { locator, count } = await targetMatches(root, selector);
	if (count !== 1) {
		if (!count)
			throw new CommandError(
				"ELEMENT_NOT_FOUND",
				t("browser.refs.noElementMatchesSelector", { selector }),
				2,
			);
		throw new CommandError(
			"AMBIGUOUS_TARGET",
			t("browser.refs.matchedElementsUseUniqueSelectorOr", { count }),
			2,
		);
	}
	return locator;
}

export async function attachedTarget(root: DocumentRoot, target: string) {
	// Leave normal CSS waiting/actionability to Playwright.
	return target.startsWith("@")
		? (await targetMatches(root, target)).locator
		: targetLocator(root, target);
}
