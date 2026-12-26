import { t } from "@boathook/i18n";
import { driverOptions } from "../browser/driver.ts";
import { singleElement } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

import { limitContent } from "./text.ts";

export async function handleHtml(
	page: DocumentRoot,
	target: string | undefined,
	{ inner, json }: { inner?: boolean; json?: boolean },
): Promise<Response> {
	const root = target === undefined ? null : await singleElement(page, target);

	const raw = root
		? await root.evaluate(
				(el, inside) => (inside ? el.innerHTML : el.outerHTML),
				!!inner,
				driverOptions(),
			)
		: await page.evaluate(
				(inside) =>
					inside
						? document.documentElement.innerHTML
						: document.documentElement.outerHTML,
				!!inner,
			);
	const { content: html, truncated } = limitContent(raw);
	if (json) return jsonResponse({ html, truncated });
	return {
		ok: true,
		data: truncated
			? t("commands.html.truncated", { html, limit: html.length })
			: html,
	};
}
