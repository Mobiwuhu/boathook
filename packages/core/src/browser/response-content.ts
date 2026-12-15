import type { Response } from "playwright";

export type Header = { name: string; value: string };
export type ContentMode = "none" | "text" | "all";
export type CapturedBody = { text: string; encoding?: "base64" };
const MAX_BODY = 64 * 1024;

export function findHeader(headers: Header[], name: string) {
	return headers.find((header) => header.name === name)?.value;
}

export function bodySize(headers: Header[]) {
	const size = findHeader(headers, "content-length");
	return size && /^[0-9]+$/.test(size) && Number.isSafeInteger(Number(size))
		? Number(size)
		: -1;
}

export function responseContent(headers: Header[], mode: ContentMode) {
	if (mode === "none") return;
	const size = bodySize(headers);
	if (size < 0 || size > MAX_BODY) return;
	const encoding = findHeader(headers, "content-encoding");
	if (encoding && encoding.toLowerCase() !== "identity") return;
	const mime =
		findHeader(headers, "content-type")
			?.split(";", 1)[0]
			?.trim()
			.toLowerCase() ?? "";
	const text =
		mime.startsWith("text/") ||
		(mime.startsWith("application/") &&
			["/json", "+json", "/xml", "+xml", "/javascript"].some((ending) =>
				mime.endsWith(ending),
			));
	if (text || mode === "all") return { size, text };
}

export async function readResponseBody(
	response: Response,
	{ size, text }: { size: number; text: boolean },
): Promise<CapturedBody | undefined> {
	const body = await response.body().catch(() => undefined);
	if (!body || body.length !== size) return;
	return text
		? { text: body.toString("utf8") }
		: { text: body.toString("base64"), encoding: "base64" };
}
