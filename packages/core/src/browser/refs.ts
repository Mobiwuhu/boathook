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
import { driverOptions } from "./driver.ts";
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
	driverRef?: string;
};

export type RefEntry = {
	ref: string;
	driverRef: string;
	role: string;
	name: string;
	nthMatch: number;
	totalMatches: number;
};

export type SnapshotDocument = {
	handle: Pick<DocumentHandle, "evaluate">;
	contains: (ref: string) => boolean;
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

// One bounded public projection per tab, never persisted.
export type SnapshotBaseline = {
	id: string;
	revision: number;
	scope: string;
	body: string;
};

export type RefState = {
	publishedNavigation?: number;
	snapshotId?: string;
	entries: Map<string, RefEntry>;
	documents: DocumentHandle[];
	generation: number;
	signature?: string;
	baseline?: SnapshotBaseline;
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

// Patchright types ariaSnapshotJSON as Serializable. Only project fields that
// belong to the public tree. Field text may contain passwords, and URLs can
// include query parameters. The command reads those separately with redaction.
type Box = NonNullable<Awaited<ReturnType<Locator["boundingBox"]>>>;
type AriaNode =
	| string
	| {
			role: string;
			name?: string;
			text?: string;
			ref?: string;
			level?: number;
			checked?: boolean | "mixed";
			disabled?: boolean;
			expanded?: boolean;
			selected?: boolean;
			children?: AriaNode[];
			box?: Box;
	  };
const FIELD_ROLES = new Set([
	"textbox",
	"searchbox",
	"spinbutton",
	"combobox",
	"slider",
]);

export function isValueRole(role: string) {
	return FIELD_ROLES.has(role);
}

export function fromAriaSnapshot(
	tree: AriaNode[],
	boxes?: Map<string, Box>,
	seen = new Set<string>(),
): AccessibilityNode[] {
	return tree.map((item): AccessibilityNode => {
		if (typeof item === "string") return { role: "text", name: item };
		const { role, ref, level, checked, selected, disabled, expanded } = item;
		const name = item.name || (isValueRole(role) ? "" : (item.text ?? ""));
		const node: AccessibilityNode = { role, name };
		if (ref && /^(?:f\d+)?e\d+$/.test(ref)) {
			if (seen.has(ref))
				throw new CommandError(
					"STALE_REF",
					t("browser.refs.duplicateDriverRef"),
					2,
				);
			seen.add(ref);
			node.driverRef = ref;
			// Child frames report local rectangles. Only main-frame rectangles
			// are already in screenshot viewport coordinates.
			if (boxes && ref.startsWith("e") && item.box) boxes.set(ref, item.box);
		}
		if (level !== undefined) node.level = level;
		if (checked !== undefined) node.checked = checked;
		if (selected !== undefined) node.selected = selected;
		if (disabled !== undefined) node.disabled = disabled;
		if (expanded !== undefined) node.expanded = expanded;
		if (item.children?.length)
			node.children = fromAriaSnapshot(item.children, boxes, seen);
		return node;
	});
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
			node.driverRef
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
	// Driver numbers can repeat in other tabs and child documents. Only carry
	// bindings from the preceding index in this document generation.
	const prior = new Map<string, RefEntry>();
	if (
		scoped &&
		!scoped.state.stale &&
		scoped.state.publishedNavigation === scoped.state.navigation
	) {
		for (const entry of scoped.state.entries.values())
			prior.set(entry.driverRef, entry);
	}
	for (const entry of entries) {
		const key = `${entry.role}::${entry.name}`;
		const nthMatch = seen.get(key) ?? 0;
		seen.set(key, nthMatch + 1);

		const old = prior.get(entry.driverRef as string);
		const ref =
			old && old.role === entry.role && old.name === entry.name
				? old.ref
				: `@e${scoped ? ++nextRef : newRefs.size + 1}`;
		nodeRefs?.set(entry, ref);
		newRefs.set(ref, {
			ref,
			driverRef: entry.driverRef as string,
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
	state.baseline = undefined;
	state.publishedNavigation = state.navigation;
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
		boxes?: Map<string, Box>;
		scope: unknown;
		publish?: false;
		snapshotId?: string;
		jsonSnapshot?: boolean;
		expectedNavigation?: number;
		blocked: boolean;
		project: (nodes: AccessibilityNode[]) => AccessibilityNode[];
		describe?: (
			nodes: AccessibilityNode[],
			document: SnapshotDocument,
		) => Promise<void>;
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
		const rootDocument = await root.evaluateHandle(
			() => ({ doc: document }),
			undefined,
			{ isolatedContext: true },
		);
		documents.push(rootDocument);
		// AI snapshots replace the driver's lookup table even when a later
		// operation (projection, title, annotation or cancellation) fails.
		replacing = options.publish !== false;
		const optionsForDriver = driverOptions();
		const signal = optionsForDriver.signal ?? scopedRefs.getStore()?.signal;
		const raw = await options.source.ariaSnapshotJSON({
			...optionsForDriver,
			boxes: !!options.boxes,
			mode: "ai",
		});
		const parsed = fromAriaSnapshot(raw, options.boxes);
		// Patchright merges child documents only below an iframe node. Take
		// the selected document's prefix from an actual top-level driver ref
		// before projection can flatten iframe boundaries. It can be "" or fN.
		const rootPrefix = parsed
			.find((node) => node.driverRef)
			?.driverRef?.split("e", 1)[0];
		const nodes = options.project(parsed);
		const nodeRefs = new WeakMap<AccessibilityNode, string>();
		const refs =
			options.blocked || options.publish === false
				? new Map<string, RefEntry>()
				: indexRefs(nodes, "default", nodeRefs);
		// Bind participating documents before any per-node reads. A live table
		// may replace the first referenced row while we are reading other rows.
		const seenFrames = new Set<string>(rootPrefix ? [rootPrefix] : []);
		for (const { driverRef } of refs.values()) {
			const frame = driverRef.match(/^f\d+/)?.[0];
			if (frame && !seenFrames.has(frame)) seenFrames.add(frame);
			else continue;
			const element = await root
				.locator(`aria-ref=${driverRef}`)
				.elementHandle(driverOptions());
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
		await options.describe?.(nodes, {
			handle: rootDocument,
			contains: (ref) =>
				rootPrefix !== undefined && ref.startsWith(`${rootPrefix}e`),
		});
		const title = await root.title();
		if (options.publish === false && !(await sameDocument(rootDocument)))
			throw new Error(
				t("browser.refs.documentChangedDuringSnapshotRunSnapshot"),
			);
		if (state.navigation !== revision)
			throw new Error(
				t("browser.refs.documentChangedDuringSnapshotRunSnapshot"),
			);
		signal?.throwIfAborted();
		// JSON polling may omit the tree. Include the document generation and
		// projected driver identities so even identical replacement controls
		// force a full reply. Actionable deltas compare the public projection.
		const signature = options.jsonSnapshot
			? new Bun.CryptoHasher("sha256")
					.update(JSON.stringify([revision, options.scope, title, nodes]))
					.digest("hex")
			: undefined;
		const verify = async () => {
			const live = await Promise.all(documents.map(sameDocument));
			signal?.throwIfAborted();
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
				...(signature && signature === state.signature
					? { kind: "unchanged", baseRevision: state.generation }
					: { kind: "full" }),
			},
			verify,
		);
		if (state.navigation !== revision)
			throw new Error(
				t("browser.refs.documentChangedDuringSnapshotRunSnapshot"),
			);
		signal?.throwIfAborted();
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
	state.baseline = undefined;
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
	state.baseline = undefined;
	state.publishedNavigation = undefined;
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
