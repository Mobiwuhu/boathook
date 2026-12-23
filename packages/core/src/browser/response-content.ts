import type { Response } from "playwright";

export type Header = { name: string; value: string };
export type ContentMode = "none" | "text" | "all";
export type CapturedBody = { text: string; encoding?: "base64" };
const MAX_BODY = 64 * 1024;

function findHeader(headers: Header[], name: string) {
	return headers.find((header) => header.name === name)?.value;
}

function bodySize(headers: Header[]) {
	const size = findHeader(headers, "content-length");
	return size && /^[0-9]+$/.test(size) && Number.isSafeInteger(Number(size))
		? Number(size)
		: -1;
}

export function responseMimeType(headers: Header[]): string {
	return (
		findHeader(headers, "content-type")
			?.split(";", 1)[0]
			?.trim()
			.toLowerCase() ?? ""
	);
}

const TEXTUAL_TYPES = new Set([
	"application/ecmascript",
	"application/graphql",
	"application/javascript",
	"application/json",
	"application/x-javascript",
	"application/x-www-form-urlencoded",
	"image/svg",
	"image/svg+xml",
]);

export function isTextualResponse(mime: string): boolean {
	return (
		mime.startsWith("text/") ||
		TEXTUAL_TYPES.has(mime) ||
		/^application\/(?:xml.*|.+\+(?:json|xml))$/.test(mime)
	);
}

export function responseContent(headers: Header[], mode: ContentMode) {
	if (mode === "none") return;
	const size = bodySize(headers);
	if (size < 0 || size > MAX_BODY) return;
	const encoding = findHeader(headers, "content-encoding");
	if (encoding && encoding.toLowerCase() !== "identity") return;
	const mime = responseMimeType(headers);
	const text =
		mime.startsWith("text/") ||
		(mime.startsWith("application/") &&
			["/json", "+json", "/xml", "+xml", "/javascript"].some((ending) =>
				mime.endsWith(ending),
			));
	if (text || mode === "all") return { size, text };
}

export async function readResponseBytes(
	response: Response,
	signal?: AbortSignal,
): Promise<Buffer | undefined> {
	signal?.throwIfAborted();
	const pending = response.body().catch(() => undefined);
	if (!signal) return pending;
	const cancelled = Promise.withResolvers<undefined>();
	const cancel = () => cancelled.resolve(undefined);
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const bytes = await Promise.race([pending, cancelled.promise]);
		signal.throwIfAborted();
		return bytes;
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

export async function readResponseBody(
	response: Response,
	{ size, text }: { size: number; text: boolean },
): Promise<CapturedBody | undefined> {
	const body = await readResponseBytes(response);
	if (!body || body.length !== size) return;
	return text
		? { text: body.toString("utf8") }
		: { text: body.toString("base64"), encoding: "base64" };
}
