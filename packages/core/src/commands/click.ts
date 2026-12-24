import { t } from "@boathook/i18n";
import type { ElementHandle, Locator } from "playwright";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { type ClickInput, clickInput } from "./pointer.ts";

async function withNearest(
	page: DocumentRoot,
	locator: Locator,
	near: string,
	deadline: number | undefined,
	signal: AbortSignal | undefined,
	perform: (element: ElementHandle) => Promise<Response>,
) {
	const anchor = page.getByText(near);
	const box = await anchor.boundingBox({
		signal,
		timeout: Math.min(5000, browserTimeout(deadline)),
	});
	if (!box) throw new Error(t("commands.click.nearAnchorMustBeVisible"));
	const x = box.x + box.width / 2,
		y = box.y + box.height / 2;
	const candidates = await locator.elementHandles();
	try {
		let best: ElementHandle | undefined;
		let distance = Infinity;
		for (const match of candidates) {
			const rect = await match.boundingBox();
			if (!rect) continue;
			const d = Math.hypot(
				rect.x + rect.width / 2 - x,
				rect.y + rect.height / 2 - y,
			);
			if (d === distance) best = undefined;
			if (d < distance) {
				distance = d;
				best = match;
			}
		}
		if (!best)
			throw new Error(t("commands.click.noUniqueVisibleMatchNearAnchor"));
		return await perform(best);
	} finally {
		await Promise.all(
			candidates.map((candidate) => candidate.dispose().catch(() => {})),
		);
	}
}

type ActivationOptions = {
	near?: string;
	signal?: AbortSignal;
	deadline?: number;
	input?: ClickInput;
	double?: boolean;
};

export async function handleClick(
	page: DocumentRoot,
	locator: Locator,
	target: string,
	{ near, deadline, signal, input, double }: ActivationOptions = {},
): Promise<Response> {
	const activate = async (element: Locator | ElementHandle) => {
		const timeout = browserTimeout(deadline);
		const driverOptions = { timeout, signal, ...clickInput(input ?? {}) };
		if (double) await element.dblclick(driverOptions);
		else await element.click(driverOptions);
		return {
			ok: true as const,
			data: double
				? t("commands.click.doubleClicked", { target })
				: t("commands.click.clicked", { target }),
		};
	};
	return near === undefined
		? activate(locator)
		: withNearest(page, locator, near, deadline, signal, activate);
}
