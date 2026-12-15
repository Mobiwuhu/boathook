import type { Locator } from "playwright";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/result.ts";
import { handleClick } from "./click.ts";
import { readProperty } from "./dom-read.ts";
import { handleFill } from "./fill.ts";
import { handleHover } from "./hover.ts";
import { handleCheck } from "./keyboard.ts";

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
	switch (action) {
		case "click":
			return handleClick(root, locator, target, { deadline });
		case "fill":
			return handleFill(locator, value ?? "", json);
		case "check":
			return handleCheck(locator, true, { deadline, json });
		case "hover":
			return handleHover(locator, target, deadline);
		case "text":
			return readProperty(locator, "text", json, deadline);
	}
}
