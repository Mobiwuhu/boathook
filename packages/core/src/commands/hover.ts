import { setTimeout as sleep } from "node:timers/promises";
import { t } from "@boathook/i18n";
import type { Locator } from "playwright";
import { driverOptions } from "../browser/driver.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export async function handleHover(
	locator: Locator,
	target: string,
	duration = 0,
	request: { readonly json?: boolean } = {},
): Promise<Response> {
	const options = driverOptions();
	await locator.hover(options);
	if (duration) await sleep(duration, undefined, { signal: options.signal });
	if (request.json)
		return jsonResponse({ hovered: true, target, durationMs: duration });
	return {
		ok: true,
		data: duration
			? t("commands.hover.heldMs", { target, duration })
			: t("commands.hover.hovered", { target }),
	};
}
