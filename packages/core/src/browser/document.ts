import type { JSHandle } from "playwright";

export type DocumentHandle = JSHandle<{ doc: Document }>;

export function sameDocument(handle: DocumentHandle) {
	return handle.evaluate((value) => value.doc === document).catch(() => false);
}

export function releaseDocuments(documents: readonly DocumentHandle[]) {
	for (const handle of documents) void handle.dispose().catch(() => {});
}
