import { get as getHttp, type IncomingMessage } from "node:http";
import { get as getHttps } from "node:https";
import { CommandError, isCommandError } from "@boathook/plugin-sdk";
import { decodeHTML } from "entities";
import { z } from "incur";

const maxBodyBytes = 1024 * 1024;
const maxRedirects = 5;
const maxIndexRequests = 8;
const markdown = "text/markdown";
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export const httpReadOptions = z.object({
	raw: z
		.boolean()
		.optional()
		.describe("Return the original UTF-8 text body (requires URL)"),
	requireMd: z
		.boolean()
		.optional()
		.describe("Require Content-Type: text/markdown (requires URL)"),
	llms: z
		.enum(["index", "full"])
		.optional()
		.describe("Find the nearest llms.txt or llms-full.txt (requires URL)"),
});

const httpReadInput = httpReadOptions
	.extend({ url: z.string().min(1) })
	.strict();

function readUrl(value: string, base?: URL) {
	const url = URL.parse(value, base);
	if (
		!url ||
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username ||
		url.password
	)
		throw new CommandError(
			"READ_URL_INVALID",
			"Choose an HTTP(S) URL without embedded credentials.",
			2,
		);
	url.hash = "";
	return url;
}

function responseOf(
	url: URL,
	accept: string,
	signal: AbortSignal,
): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		const get = url.protocol === "https:" ? getHttps : getHttp;
		// An explicit direct connection avoids importing a browser or ambient proxy identity.
		get(
			url,
			{
				agent: false,
				signal,
				headers: { accept, "accept-encoding": "identity" },
			},
			resolve,
		).once("error", reject);
	});
}

function reader(signal: AbortSignal) {
	let redirects = maxRedirects;
	return async (initial: URL, accept: string, sameOrigin?: string) => {
		let url = initial;
		for (;;) {
			if (sameOrigin && url.origin !== sameOrigin)
				throw new CommandError(
					"READ_REDIRECT_ORIGIN",
					"Document index redirects must stay on the original origin.",
				);
			const response = await responseOf(url, accept, signal);
			const status = response.statusCode ?? 0;
			if (!redirectStatuses.has(status)) {
				const typeHeader = response.headers["content-type"] ?? "";
				return {
					url,
					status,
					typeHeader,
					type: typeHeader.split(";", 1)[0]?.trim().toLowerCase() ?? "",
					response,
				};
			}
			const location = response.headers.location;
			response.destroy();
			if (!location)
				throw new CommandError(
					"READ_REDIRECT_INVALID",
					"Redirect response did not include Location.",
				);
			if (!redirects--)
				throw new CommandError(
					"READ_TOO_MANY_REDIRECTS",
					"Document read exceeded five redirects.",
				);
			url = readUrl(location, url);
		}
	};
}

type Reply = Awaited<ReturnType<ReturnType<typeof reader>>>;

function textual(type: string) {
	return (
		type.startsWith("text/") ||
		/^application\/(?:json|xml|yaml|x-yaml|[-.\w]+\+(?:json|xml))$/.test(type)
	);
}

async function readBody({ response, type, typeHeader }: Reply) {
	try {
		const encoding = response.headers["content-encoding"]?.toLowerCase();
		if (!textual(type) || (encoding && encoding !== "identity"))
			throw new CommandError(
				"READ_UNSUPPORTED_RESPONSE",
				"The response is not an uncompressed text document.",
			);
		const charset = typeHeader
			.match(/;\s*charset\s*=\s*"?([^";\s]+)/i)?.[1]
			?.toLowerCase();
		if (charset && charset !== "utf-8" && charset !== "utf8")
			throw new CommandError(
				"READ_UNSUPPORTED_RESPONSE",
				"The response charset must be UTF-8.",
			);
		if (Number(response.headers["content-length"]) > maxBodyBytes)
			throw new CommandError(
				"READ_BODY_TOO_LARGE",
				"The response body exceeds 1 MiB.",
			);
		let bytes = 0;
		const chunks: Uint8Array[] = [];
		for await (const chunk of response) {
			bytes += chunk.byteLength;
			if (bytes > maxBodyBytes)
				throw new CommandError(
					"READ_BODY_TOO_LARGE",
					"The response body exceeds 1 MiB.",
				);
			chunks.push(chunk);
		}
		try {
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
				Buffer.concat(chunks, bytes),
			);
		} catch {
			throw new CommandError(
				"READ_UNSUPPORTED_RESPONSE",
				"The response is not valid UTF-8 text.",
			);
		}
	} finally {
		response.destroy();
	}
}

function markdownVariant(url: URL) {
	const path = url.pathname.replace(/\/+$/, "");
	if (!path || path.endsWith(".md")) return undefined;
	const variant = new URL(url);
	variant.pathname = `${path}.md`;
	return variant;
}

function indexCandidates(url: URL, mode: "index" | "full") {
	const filename = mode === "index" ? "llms.txt" : "llms-full.txt";
	let directory = url.pathname.replace(/\/+$/, "");
	if (!url.pathname.endsWith("/") && /\/[^/]+\.[^/]+$/.test(directory))
		directory = directory.slice(0, directory.lastIndexOf("/"));
	const result: URL[] = [];
	for (let index = 0; index < maxIndexRequests; index++) {
		if (index === maxIndexRequests - 1) directory = "";
		const target = new URL(url.origin);
		target.pathname = `${directory}/${filename}`;
		result.push(target);
		if (!directory) break;
		directory = directory.slice(0, directory.lastIndexOf("/"));
	}
	return result;
}

async function findIndex(
	request: ReturnType<typeof reader>,
	url: URL,
	mode: "index" | "full",
) {
	for (const candidate of indexCandidates(url, mode)) {
		const reply = await request(
			candidate,
			"text/plain, text/markdown",
			url.origin,
		);
		if (
			reply.status === 404 ||
			reply.status === 410 ||
			(reply.status === 200 && reply.type === "text/html")
		) {
			reply.response.destroy();
			continue;
		}
		if (
			reply.status >= 200 &&
			reply.status < 300 &&
			reply.type !== "text/plain" &&
			reply.type !== markdown
		) {
			reply.response.destroy();
			throw new CommandError(
				"READ_UNSUPPORTED_RESPONSE",
				"The document index must be plain text or Markdown.",
			);
		}
		return reply;
	}
	throw new CommandError(
		"READ_INDEX_NOT_FOUND",
		"No document index was found on the URL's ancestor paths.",
	);
}

async function htmlText(html: string) {
	const clean = await new HTMLRewriter()
		.on(
			"head, script, style, nav, aside, footer, form, iframe, noscript, svg, template, [hidden], [aria-hidden=true]",
			{
				element: (element) => {
					element.remove();
				},
			},
		)
		.on(
			"main, article, section, div, p, li, blockquote, pre, tr, h1, h2, h3, h4, h5, h6",
			{
				element(element) {
					const heading = /^h[1-6]$/.test(element.tagName)
						? `${"#".repeat(Number(element.tagName[1]))} `
						: "";
					element.before(`\n${heading}`);
					element.after("\n");
				},
			},
		)
		.on("br", {
			element: (element) => {
				element.replace("\n");
			},
		})
		.transform(new Response(html))
		.text();
	const chunks: string[] = [];
	await new HTMLRewriter()
		.onDocument({
			text: (text) => {
				chunks.push(text.text);
			},
		})
		.transform(new Response(clean))
		.text();
	return decodeHTML(chunks.join(""))
		.split(/\r?\n/)
		.map((line) => line.trim().replace(/\s+/g, " "))
		.filter(Boolean)
		.join("\n\n");
}

export async function readHttpDocument(input: unknown, timeout?: number) {
	const options = httpReadInput.safeParse(input);
	if (!options.success)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			z.prettifyError(options.error),
			2,
		);
	const { url, raw, requireMd, llms } = options.data;
	if (llms && (raw || requireMd))
		throw new CommandError(
			"INVALID_ARGUMENTS",
			"Use --llms without --raw or --require-md.",
			2,
		);
	const target = readUrl(url);
	const signal = AbortSignal.timeout(Math.min(timeout ?? 10_000, 60_000));
	const request = reader(signal);
	try {
		const accept =
			raw && !requireMd
				? "*/*"
				: "text/markdown, text/plain;q=0.9, text/html;q=0.8, */*;q=0.1";
		let reply = llms
			? await findIndex(request, target, llms)
			: await request(target, accept);
		if (
			requireMd &&
			reply.type !== markdown &&
			(reply.status < 300 || reply.status === 404)
		) {
			const variant = markdownVariant(reply.url);
			if (variant) {
				reply.response.destroy();
				reply = await request(variant, markdown, variant.origin);
			}
		}
		if (
			requireMd &&
			(reply.status === 404 ||
				(reply.status >= 200 && reply.status < 300 && reply.type !== markdown))
		) {
			reply.response.destroy();
			throw new CommandError(
				"READ_MARKDOWN_REQUIRED",
				"No response with Content-Type: text/markdown was found.",
			);
		}
		if (reply.status < 200 || reply.status >= 300) {
			reply.response.destroy();
			throw new CommandError(
				"READ_HTTP_ERROR",
				`Document server returned HTTP ${reply.status}.`,
			);
		}
		const body = await readBody(reply);
		const content =
			!raw && reply.type === "text/html" ? await htmlText(body) : body;
		signal.throwIfAborted();
		return {
			url: reply.url.href,
			status: reply.status,
			contentType: reply.type,
			content,
		};
	} catch (error) {
		if (signal.aborted)
			throw new CommandError(
				"READ_TIMEOUT",
				"The HTTP document read timed out.",
				3,
			);
		if (isCommandError(error)) throw error;
		throw new CommandError(
			"READ_NETWORK_ERROR",
			"Could not read the HTTP document.",
		);
	}
}
