import { expect, mock, test } from "bun:test";
import {
	type DocumentHandle,
	releaseDocuments,
	SnapshotHistory,
} from "../packages/core/src/browser/snapshot-history.ts";
import type { DocumentRoot } from "../packages/core/src/browser/tabs.ts";

function documentHandle() {
	let alive = true;
	const dispose = mock(async () => {});
	const handle = {
		dispose,
		evaluate: async () => alive,
	} as unknown as DocumentHandle;
	return {
		handle,
		dispose,
		replace: () => {
			alive = false;
		},
	};
}

function baseline(root: DocumentRoot, handle: DocumentHandle, depth: number) {
	return {
		root,
		title: "fixture",
		nodes: [{ role: "button", name: "Ready" }],
		documents: [handle],
		view: { depth },
		revision: depth + 1,
	};
}

test("snapshot history retains a shared handle until its last owner releases it", async () => {
	const root = {} as DocumentRoot;
	const history = new SnapshotHistory();
	const { handle, dispose } = documentHandle();
	const entry = baseline(root, handle, 0);
	try {
		expect(history.store(entry)).toBe(true);
		releaseDocuments([handle]);
		expect(dispose).not.toHaveBeenCalled();
		expect(await history.find(root)).toBe(entry);
	} finally {
		history.clear();
	}
	expect(dispose).toHaveBeenCalledTimes(1);
});

test("snapshot history evicts least recently published views and rejects oversized entries", async () => {
	const root = {} as DocumentRoot;
	const history = new SnapshotHistory();
	const documents = Array.from({ length: 7 }, documentHandle);
	try {
		for (const [depth, doc] of documents.entries()) {
			expect(history.store(baseline(root, doc.handle, depth))).toBe(true);
			releaseDocuments([doc.handle]);
		}
		expect(documents[0]?.dispose).toHaveBeenCalledTimes(1);
		expect(await history.find(root, { depth: 0 })).toBeUndefined();
		expect((await history.find(root))?.revision).toBe(7);
		const current = documentHandle();
		const large = baseline(root, current.handle, 6);
		large.title = "x".repeat(300_000);
		expect(history.store(large)).toBe(false);
		expect(await history.find(root, { depth: 6 })).toBeUndefined();
		releaseDocuments([current.handle]);
		expect(current.dispose).toHaveBeenCalledTimes(1);
	} finally {
		history.clear();
	}
	for (const { dispose } of documents) expect(dispose).toHaveBeenCalledTimes(1);
});

test("an invalid document drops its own baseline and preserves another frame", async () => {
	const root = {} as DocumentRoot;
	const frame = {} as DocumentRoot;
	const history = new SnapshotHistory();
	const first = documentHandle();
	const second = documentHandle();
	try {
		history.store(baseline(root, first.handle, 0));
		history.store(baseline(frame, second.handle, 0));
		releaseDocuments([first.handle, second.handle]);
		first.replace();
		expect(await history.find(root)).toBeUndefined();
		expect(first.dispose).toHaveBeenCalledTimes(1);
		expect(await history.find(frame)).toBeDefined();
		expect(second.dispose).not.toHaveBeenCalled();
	} finally {
		history.clear();
	}
});
