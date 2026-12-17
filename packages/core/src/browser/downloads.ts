import { EventEmitter, once } from "node:events";
import { t } from "@boathook/i18n";
import type { Download, Page } from "playwright";

// BrowserContext owns the temporary files. This page owns only the receipts.
export class PageDownloads {
	private readonly pending: { id: number; file: Download }[] = [];
	private readonly events = new EventEmitter();
	private sequence = 0;
	private clickCursor = 0;
	private closed = false;

	constructor(private readonly page: Page) {
		page.on("download", this.record);
	}

	private record = (file: Download) => {
		this.pending.push({ id: ++this.sequence, file });
		if (this.pending.length > 32) this.pending.shift();
		this.events.emit("change");
	};
	get cursor() {
		return this.sequence;
	}

	// The locator may spend most of its deadline waiting for actionability.
	// Exclude downloads that started before the trusted click actually fired.
	clicked() {
		this.clickCursor = this.sequence;
	}

	afterClick(start: number) {
		return Math.max(start, this.clickCursor);
	}

	async take(
		signal: AbortSignal,
		after = 0,
		matches: (url: string) => boolean = () => true,
	): Promise<Download> {
		for (;;) {
			signal.throwIfAborted();
			if (this.closed)
				throw new Error(t("browser.downloads.downloadPageClosed"));
			const index = this.pending.findIndex(
				({ id, file }) => id > after && matches(file.url()),
			);
			if (index >= 0) {
				const [receipt] = this.pending.splice(index, 1);
				if (receipt) return receipt.file;
			}
			await once(this.events, "change", { signal });
		}
	}

	dispose() {
		this.closed = true;
		this.page.off("download", this.record);
		this.pending.length = 0;
		this.events.emit("change");
	}
}
