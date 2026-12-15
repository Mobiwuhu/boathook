import type { ElementHandle, Locator } from "playwright";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/result.ts";
import { DEFAULT_TIMEOUT_MS } from "../runtime/timeout.ts";

// A native prompt holds the original click open until another CLI answers it.
// Keep that time inside the command (or Flow step) budget, including --near.
function clickTimeout(deadline?: number) {
	if (deadline === undefined) return DEFAULT_TIMEOUT_MS;
	// Let Playwright report a blocked target before the outer deadline can
	// turn its diagnostic into an indeterminate command outcome.
	const remaining = deadline - performance.now();
	const reply = Math.min(250, remaining / 10);
	return Math.max(1, Math.floor(remaining - reply));
}

async function clickNearest(
	page: DocumentRoot,
	locator: Locator,
	near: string,
	deadline?: number,
) {
	const anchor = page.getByText(near);
	const box = await anchor.boundingBox({
		timeout: Math.min(5000, clickTimeout(deadline)),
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
		await best.click({ timeout: clickTimeout(deadline) });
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
	{ near, deadline }: { near?: string; deadline?: number } = {},
): Promise<Response> {
	if (near !== undefined) await clickNearest(page, locator, near, deadline);
	else await locator.click({ timeout: clickTimeout(deadline) });
	const data = `Clicked ${target}`;
	return { ok: true, data };
}
