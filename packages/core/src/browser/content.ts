import type { Request } from "../ipc/protocol.ts";
import type { ContentSource, Response } from "../ipc/result.ts";
import type { DocumentRoot } from "./tabs.ts";

export type PageContent = {
	source: "document" | "page" | "destination" | "mixed";
	mediaType?: string;
};

function describeOrigin(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		if (parsed.protocol === "http:" || parsed.protocol === "https:")
			return parsed.origin;
	} catch {}
}

export function pageSource(
	tabId: string,
	mediaType: string,
	url = "",
): Extract<ContentSource, { kind: "page" }> {
	const origin = describeOrigin(url);
	return { kind: "page", tabId, mediaType, ...(origin && { origin }) };
}

export async function runWithPageSource(
	request: Request,
	content: PageContent | undefined,
	tabId: string,
	page: DocumentRoot,
	target: () => DocumentRoot,
	run: () => Response | Promise<Response>,
): Promise<Response> {
	if (!request.contentBoundaries || !content) return run();
	const { source, mediaType = "application/json" } = content;
	function readUrl() {
		if (source === "mixed") return undefined;
		try {
			return (source === "document" ? target() : page).url();
		} catch {
			return undefined;
		}
	}
	const initial = source === "destination" ? undefined : readUrl();
	const response = await run();
	return {
		...response,
		content: response.content ?? [
			pageSource(
				tabId,
				mediaType,
				source === "destination" ? readUrl() : initial,
			),
		],
	};
}
