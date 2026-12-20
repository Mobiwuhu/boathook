import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { JSHandle } from "playwright";
import type { DocumentRoot } from "./tabs.ts";

export type DocumentHandle = JSHandle<{ doc: Document }>;

export function sameDocument(handle: DocumentHandle) {
	return handle.evaluate((value) => value.doc === document).catch(() => false);
}

export function releaseDocuments(documents: readonly DocumentHandle[]) {
	for (const handle of documents) void handle.dispose().catch(() => {});
}

export function requireLiveDocument(root: DocumentRoot): void {
	if ("isDetached" in root && root.isDetached())
		throw new CommandError(
			"FRAME_DETACHED",
			t("browser.document.selectedFrameDetachedUseFrameMain"),
			2,
		);
}
