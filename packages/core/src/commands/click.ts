import type { ElementHandle, Locator } from "playwright";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/result.ts";
import { handleSnapshot } from "./snapshot.ts";

async function clickNearest(
	page: DocumentRoot,
	locator: Locator,
	near: string,
) {
	const anchor = page.getByText(near);
	const box = await anchor.boundingBox({ timeout: 5000 });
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
		await best.click({ timeout: 10000 });
	} finally {
		await Promise.all(
			candidates.map((candidate) => candidate.dispose().catch(() => {})),
		);
	}
}

export async function handleClick(
	page: DocumentRoot,
	locator: Locator,
	target: string,
	{ near, autoSnapshot }: { near?: string; autoSnapshot?: boolean } = {},
): Promise<Response> {
	const before = autoSnapshot ? page.url() : undefined;
	if (near !== undefined) await clickNearest(page, locator, near);
	else await locator.click({ timeout: 10_000 });
	let data = `Clicked ${target}`;
	if (autoSnapshot) {
		await page
			.waitForLoadState("domcontentloaded", { timeout: 3000 })
			.catch(() => {});
		if (before && before !== page.url())
			data += `\nNavigated to: ${page.url()}`;
		const snapshot = await handleSnapshot(page);
		if (snapshot.ok) data += `\n\n${snapshot.data}`;
	}
	return { ok: true, data };
}
