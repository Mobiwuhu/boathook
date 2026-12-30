import { t } from "@boathook/i18n";
import type { ElementHandle, Locator } from "playwright";
import { driverOptions } from "../browser/driver.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { type ClickInput, clickInput } from "./pointer.ts";

async function withNearest(
	page: DocumentRoot,
	locator: Locator,
	near: string,
	perform: (element: ElementHandle) => Promise<Response>,
) {
	const anchor = page.getByText(near);
	const box = await anchor.boundingBox(driverOptions());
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
	input?: ClickInput;
	double?: boolean;
	request?: { readonly json?: boolean };
};

export async function handleClick(
	page: DocumentRoot,
	locator: Locator,
	target: string,
	{ near, input, double, request }: ActivationOptions = {},
): Promise<Response> {
	const activate = async (element: Locator | ElementHandle) => {
		const options = { ...driverOptions(), ...clickInput(input ?? {}) };
		if (double) await element.dblclick(options);
		else await element.click(options);
		if (request?.json)
			return jsonResponse({
				clicked: true,
				target,
				button: input?.button ?? "left",
				clickCount: double ? 2 : 1,
				near,
			});
		return {
			ok: true as const,
			data: double
				? t("commands.click.doubleClicked", { target })
				: t("commands.click.clicked", { target }),
		};
	};
	return near === undefined
		? activate(locator)
		: withNearest(page, locator, near, activate);
}
