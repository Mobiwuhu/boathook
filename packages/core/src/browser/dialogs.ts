import { randomUUID } from "node:crypto";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { Dialog, Page } from "playwright";

export type DialogAnswer =
	| { action: "accept"; text?: string }
	| { action: "dismiss" };

export class PendingDialog {
	readonly id = `d-${randomUUID()}`;
	readonly type: string;
	readonly message: string;
	readonly settled: Promise<void>;
	private readonly input = Promise.withResolvers<DialogAnswer | undefined>();
	private disposition: "waiting" | "answered" | "closed" = "waiting";

	constructor(dialog: Dialog) {
		this.type = dialog.type();
		this.message = dialog.message();
		this.settled = this.input.promise.then((answer) => {
			if (answer?.action === "accept") return dialog.accept(answer.text);
			if (answer?.action === "dismiss") return dialog.dismiss();
		});
	}

	get waiting(): boolean {
		return this.disposition === "waiting";
	}

	get closed(): boolean {
		return this.disposition === "closed";
	}

	answer(answer?: DialogAnswer): Promise<void> | undefined {
		if (!this.waiting) return;
		this.disposition = answer ? "answered" : "closed";
		this.input.resolve(answer);
		return this.settled;
	}
}

export class PageDialogs {
	autoMode: DialogAnswer["action"] | "none" = "none";
	private readonly observed = new WeakMap<Dialog, PendingDialog>();
	private current?: PendingDialog;
	onOpen?: (pending: PendingDialog) => void;

	constructor(
		page: Page,
		private readonly tabId?: string,
	) {
		page.on("dialog", (dialog) => this.capture(dialog));
		page.once("close", () => this.current?.answer());
	}

	get pending(): PendingDialog | undefined {
		return this.current?.waiting ? this.current : undefined;
	}

	assertUnblocked(): void {
		const dialog = this.pending;
		if (dialog)
			throw new CommandError(
				"DIALOG_OPEN",
				t("browser.dialogs.blocked", {
					type: dialog.type,
					id: dialog.id,
					target: this.tabId ? `--tab ${this.tabId} ` : "",
				}),
			);
	}

	capture(dialog: Dialog): PendingDialog {
		const observed = this.observed.get(dialog);
		if (observed) return observed;
		const pending = new PendingDialog(dialog);
		this.observed.set(dialog, pending);
		this.current = pending;
		const settled = () => {
			if (this.current === pending) this.current = undefined;
		};
		void pending.settled.then(settled, settled);
		if (this.autoMode === "accept") {
			const text =
				pending.type === "prompt" ? dialog.defaultValue() : undefined;
			pending.answer({ action: "accept", text });
		}
		if (this.autoMode === "dismiss") pending.answer({ action: "dismiss" });
		this.onOpen?.(pending);
		return pending;
	}
}
