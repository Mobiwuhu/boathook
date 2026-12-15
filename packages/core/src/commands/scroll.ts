import { measure } from "../browser/display.ts";
import { refLocator, resolveRef } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";

const DIRECTIONS = new Set(["up", "down", "top", "bottom"]);

export async function handleScroll(
	page: DocumentRoot,
	args: string[],
): Promise<Response> {
	const target = args[0];
	if (!target) {
		return {
			ok: false,
			error:
				"Usage: boathook --session NAME scroll <down|up|top|bottom|@ref|x y> — scroll the page or an element into view",
		};
	}

	try {
		// Scroll element into view by ref
		if (target.startsWith("@")) {
			return await scrollToRef(page, target);
		}

		// Named direction
		if (DIRECTIONS.has(target)) {
			return await scrollDirection(page, target);
		}

		// x,y coordinates — first arg must be a number
		const x = Number(target);
		if (!Number.isNaN(x)) {
			const yArg = args[1];
			if (!yArg) {
				return {
					ok: false,
					error:
						"Unknown scroll target: expected down, up, top, bottom, @ref, or x y coordinates",
				};
			}
			const y = Number(yArg);
			if (Number.isNaN(y)) {
				return {
					ok: false,
					error:
						"Scroll coordinates must be numbers: boathook --session NAME scroll <x> <y>",
				};
			}
			return await scrollToCoordinates(page, x, y);
		}

		return {
			ok: false,
			error:
				"Unknown scroll target: expected down, up, top, bottom, @ref, or x y coordinates",
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}

async function scrollDirection(
	page: DocumentRoot,
	direction: string,
): Promise<Response> {
	switch (direction) {
		case "down":
		case "up": {
			const { visual } = await measure(page);
			const delta = visual.height;
			await page.evaluate(
				(d) => window.scrollBy(0, d),
				direction === "up" ? -delta : delta,
			);
			return { ok: true, data: `Scrolled ${direction} ${delta}px` };
		}
		case "top":
			await page.evaluate(() => window.scrollTo(0, 0));
			return { ok: true, data: "Scrolled to top" };
		case "bottom":
			await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
			return { ok: true, data: "Scrolled to bottom" };
		default:
			return { ok: false, error: `Unknown direction: ${direction}` };
	}
}

async function scrollToRef(page: DocumentRoot, ref: string): Promise<Response> {
	const resolved = resolveRef(ref);
	if ("error" in resolved) {
		return { ok: false, error: resolved.error };
	}

	const locator = refLocator(page, resolved);

	await locator.scrollIntoViewIfNeeded({ timeout: 10_000 });

	return {
		ok: true,
		data: `Scrolled ${ref} [${resolved.role}] "${resolved.name}" into view`,
	};
}

async function scrollToCoordinates(
	page: DocumentRoot,
	x: number,
	y: number,
): Promise<Response> {
	await page.evaluate(({ x, y }) => window.scrollTo(x, y), { x, y });
	return { ok: true, data: `Scrolled to (${x}, ${y})` };
}
