import { randomUUID } from "node:crypto";
import type { Dialog, Page } from "playwright";

export type DialogAnswer =
	| { action: "accept"; text?: string }
	| { action: "dismiss" };

type DialogOwner = { ownDialog: (pending: PendingDialog) => void };

export class PendingDialog {
	readonly id = `d-${randomUUID()}`;
	readonly type: string;
	readonly message: string;
	readonly settled: Promise<void>;
	private readonly input = Promise.withResolvers<DialogAnswer | undefined>();
	private readonly admission = new AbortController();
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

	get owned(): boolean {
		return this.admission.signal.aborted;
	}

	get ownership(): AbortSignal {
		return this.admission.signal;
	}

	claim(owner: DialogOwner): void {
		if (this.owned || !this.waiting) return;
		owner.ownDialog(this);
		this.admission.abort();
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
	private owner?: () => DialogOwner | undefined;

	constructor(page: Page) {
		page.on("dialog", (dialog) => this.capture(dialog));
		page.once("close", () => this.current?.answer());
	}

	get pending(): PendingDialog | undefined {
		return this.current?.waiting ? this.current : undefined;
	}

	get blocking(): Promise<void> | undefined {
		return this.current?.settled;
	}

	attach(owner: () => DialogOwner | undefined): void {
		this.owner = owner;
	}

	capture(dialog: Dialog): PendingDialog {
		const observed = this.observed.get(dialog);
		if (observed) return observed;
		const owner = this.owner?.();
		const pending = new PendingDialog(dialog);
		this.observed.set(dialog, pending);
		this.current = pending;
		if (owner) pending.claim(owner);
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
		return pending;
	}
}
