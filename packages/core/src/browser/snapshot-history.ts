import type { JSHandle } from "playwright";
import type { AccessibilityNode } from "./refs.ts";
import type { DocumentRoot } from "./tabs.ts";

const MAX_SCOPES = 6;
const MAX_BYTES = 256 * 1024;
const MAX_DOCUMENTS = 32;

export type DocumentHandle = JSHandle<{ doc: Document }>;
const owners = new WeakMap<DocumentHandle, number>();

export function sameDocument(handle: DocumentHandle) {
	return handle.evaluate((value) => value.doc === document).catch(() => false);
}

export function releaseDocuments(documents: readonly DocumentHandle[]) {
	for (const handle of documents) {
		const count = owners.get(handle) ?? 1;
		if (count > 1) owners.set(handle, count - 1);
		else {
			owners.delete(handle);
			void handle.dispose().catch(() => {});
		}
	}
}

export type SnapshotView = {
	interactive?: boolean;
	selector?: string;
	depth?: number;
	compact?: boolean;
	urls?: boolean;
};

export function viewKey(view: SnapshotView) {
	return JSON.stringify([
		!!view.interactive,
		view.selector ?? null,
		view.depth ?? null,
		!!view.compact,
		!!view.urls,
	]);
}

export type SnapshotTree = {
	title: string;
	nodes: AccessibilityNode[];
};

type Baseline = SnapshotTree & {
	root: DocumentRoot;
	documents: DocumentHandle[];
	view: SnapshotView;
	revision: number;
};

export class SnapshotHistory {
	private readonly entries: Baseline[] = [];

	async find(root: DocumentRoot, view?: SnapshotView) {
		for (let index = this.entries.length - 1; index >= 0; index--) {
			const entry = this.entries[index];
			if (
				!entry ||
				entry.root !== root ||
				(view && viewKey(entry.view) !== viewKey(view))
			)
				continue;
			if ((await Promise.all(entry.documents.map(sameDocument))).every(Boolean))
				return entry;
			this.remove(index);
		}
	}

	store(entry: Baseline) {
		const index = this.entries.findIndex(
			(previous) =>
				previous.root === entry.root &&
				viewKey(previous.view) === viewKey(entry.view),
		);
		if (index >= 0) this.remove(index);
		if (
			entry.documents.length > MAX_DOCUMENTS ||
			Buffer.byteLength(JSON.stringify([entry.title, entry.nodes])) > MAX_BYTES
		)
			return false;
		if (this.entries.length === MAX_SCOPES) this.remove(0);
		for (const handle of entry.documents)
			owners.set(handle, (owners.get(handle) ?? 1) + 1);
		this.entries.push(entry);
		return true;
	}

	clear() {
		for (const entry of this.entries) releaseDocuments(entry.documents);
		this.entries.length = 0;
	}

	private remove(index: number) {
		const [entry] = this.entries.splice(index, 1);
		if (entry) releaseDocuments(entry.documents);
	}
}
