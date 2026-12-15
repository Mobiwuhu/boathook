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
	perform: (element: ElementHandle) => Promise<Response>,
) {
	const anchor = page.getByText(near);
	const box = await anchor.boundingBox({
		timeout: Math.min(5000, browserTimeout(deadline)),
	});
	if (!box) throw new Error("The --near anchor must be visible.");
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
		if (!best) throw new Error("No unique visible match near the anchor.");
		return await perform(best);
	} finally {
		await Promise.all(
			candidates.map((candidate) => candidate.dispose().catch(() => {})),
		);
	}
}

type ActivationOptions = {
	near?: string;
	deadline?: number;
	input?: ClickInput;
	double?: boolean;
	openLinkedTab?: (url: string) => Promise<string>;
};

function linkUrl(node: Element): string {
	const href = node.getAttribute("href");
	const url = href?.trim() ? URL.parse(href, node.baseURI) : null;
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
		throw new Error("The target must have an HTTP or HTTPS href.");
	return url.href;
}

export async function handleClick(
	page: DocumentRoot,
	locator: Locator,
	target: string,
	{ near, deadline, input, double, openLinkedTab }: ActivationOptions = {},
): Promise<Response> {
	const activate = async (element: Locator | ElementHandle) => {
		const timeout = browserTimeout(deadline);
		if (openLinkedTab) {
			const href =
				"ownerFrame" in element
					? await element.evaluate(linkUrl)
					: await element.evaluate(linkUrl, undefined, { timeout });
			const url = await openLinkedTab(href);
			return { ok: true as const, data: `Opened link ${url}` };
		}
		const driverOptions = { timeout, ...(input && clickInput(input)) };
		if (double)
			await element.dblclick(
				driverOptions as Parameters<Locator["dblclick"]>[0],
			);
		else await element.click(driverOptions as Parameters<Locator["click"]>[0]);
		return {
			ok: true as const,
			data: (double ? "Double-clicked " : "Clicked ") + target,
		};
	};
	return near === undefined
		? activate(locator)
		: withNearest(page, locator, near, deadline, activate);
}
