import { setTimeout as sleep } from "node:timers/promises";
import { t } from "@boathook/i18n";
import type { Locator } from "playwright";
import type { Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";

export async function handleHover(
	locator: Locator,
	target: string,
	deadline?: number,
	duration = 0,
	signal?: AbortSignal,
): Promise<Response> {
	signal?.throwIfAborted();
	await locator.hover({ signal, timeout: browserTimeout(deadline) });
	if (duration) await sleep(duration, undefined, { signal });
	return {
		ok: true,
		data: duration
			? t("commands.hover.heldMs", { target, duration })
			: t("commands.hover.hovered", { target }),
	};
}
