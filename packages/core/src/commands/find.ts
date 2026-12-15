import type { Locator } from "playwright";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { handleClick } from "./click.ts";
import { handleFill } from "./fill.ts";

export const findActions = ["click", "fill", "check", "hover", "text"] as const;
type FindAction = (typeof findActions)[number];

export async function handleFind(
	root: DocumentRoot,
	locator: Locator,
	target: string,
	action: FindAction = "click",
	value: string | undefined,
	{ deadline, json }: { deadline?: number; json: boolean },
): Promise<Response> {
	const timeout = browserTimeout(deadline);
	switch (action) {
		case "click":
			return handleClick(root, locator, target, { deadline });
		case "fill":
			return handleFill(locator, value ?? "", json);
		case "check":
			await locator.check({ timeout });
			return { ok: true, data: `Checked ${target}` };
		case "hover":
			await locator.hover({ timeout });
			return { ok: true, data: `Hovered ${target}` };
		case "text": {
			const text = await locator.innerText({ timeout });
			return json ? jsonResponse({ text }) : { ok: true, data: text };
		}
	}
}
