import { CommandError } from "@boathook/plugin-sdk";
import type { Dialog, Page } from "playwright";

export type DialogAnswer =
	| { action: "accept"; text?: string }
	| { action: "dismiss" };

export class PendingDialog {
	readonly type: string;
	readonly message: string;
	readonly settled: Promise<void>;
	private readonly input = Promise.withResolvers<DialogAnswer | undefined>();
	private answered = false;

	constructor(
		dialog: Dialog,
		readonly owned: boolean,
	) {
		this.type = dialog.type();
		this.message = dialog.message();
		this.settled = this.input.promise.then((answer) => {
			if (answer?.action === "accept") return dialog.accept(answer.text);
			if (answer?.action === "dismiss") return dialog.dismiss();
		});
	}

	get waiting(): boolean {
		return !this.answered;
	}

	answer(answer?: DialogAnswer): Promise<void> | undefined {
		if (this.answered) return;
		this.answered = true;
		this.input.resolve(answer);
		return this.settled;
	}
}

type PageOperation = { dialogs: Set<PendingDialog>; cancelled: boolean };

export class PageDialogs {
	autoMode: DialogAnswer["action"] | "none" = "none";
	private current?: PendingDialog;
	private operation?: PageOperation;

	constructor(page: Page) {
		page.on("dialog", (dialog) => this.open(dialog));
		page.once("close", () => this.current?.answer());
	}

	get pending(): PendingDialog | undefined {
		return this.current?.waiting ? this.current : undefined;
	}

	private open(dialog: Dialog): void {
		const operation = this.operation;
		const pending = new PendingDialog(dialog, operation !== undefined);
		this.current = pending;
		operation?.dialogs.add(pending);
		const settled = () => {
			operation?.dialogs.delete(pending);
			if (this.current === pending) this.current = undefined;
		};
		void pending.settled.then(settled, settled);
		if (operation?.cancelled) pending.answer({ action: "dismiss" });
		else if (this.autoMode !== "none")
			pending.answer({ action: this.autoMode });
	}

	async during<T>(
		signal: AbortSignal | undefined,
		run: () => Promise<T>,
	): Promise<T> {
		signal?.throwIfAborted();
		if (this.pending)
			throw new CommandError(
				"DIALOG_PENDING",
				"This tab is waiting for a dialog answer. Use dialog accept or dialog dismiss.",
			);
		const operation: PageOperation = { dialogs: new Set(), cancelled: false };
		this.operation = operation;
		const cancel = () => {
			operation.cancelled = true;
			for (const dialog of operation.dialogs)
				dialog.answer({ action: "dismiss" });
		};
		const drain = async () => {
			while (operation.dialogs.size)
				await Promise.allSettled(
					Array.from(operation.dialogs, (dialog) => dialog.settled),
				);
		};
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const result = await run();
			await drain();
			return result;
		} finally {
			cancel();
			await drain();
			signal?.removeEventListener("abort", cancel);
			this.operation = undefined;
		}
	}
}
