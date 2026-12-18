import { t } from "@boathook/i18n";
import { singleElement } from "./../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";

const MAX_HTML_LENGTH = 50_000;

export async function handleHtml(
	page: DocumentRoot,
	target: string | undefined,
	{
		inner,
		json,
		deadline,
	}: { inner?: boolean; json?: boolean; deadline?: number },
): Promise<Response> {
	const root = target === undefined ? null : await singleElement(page, target);
	const timeout = browserTimeout(deadline);
	let html = root
		? await root.evaluate(
				(el, inside) => (inside ? el.innerHTML : el.outerHTML),
				!!inner,
				{ timeout },
			)
		: await page.evaluate(
				(inside) =>
					inside
						? document.documentElement.innerHTML
						: document.documentElement.outerHTML,
				!!inner,
			);
	if (html.length > MAX_HTML_LENGTH) {
		html = t("commands.html.truncated", {
			html: html.slice(0, MAX_HTML_LENGTH),
			limit: MAX_HTML_LENGTH,
		});
	}
	return inner && json ? jsonResponse({ html }) : { ok: true, data: html };
}
