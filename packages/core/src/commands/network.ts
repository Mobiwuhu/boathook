import { t } from "@boathook/i18n";
import {
	artifactDirectory,
	defaultArtifactPath,
	writeArtifact,
} from "../artifacts/store.ts";
import type {
	NetworkRequest,
	PageDiagnostics,
} from "../browser/page-diagnostics.ts";
import {
	type ContentMode,
	isTextualResponse,
	readResponseBytes,
	responseMimeType,
} from "../browser/response-content.ts";
import type { Response } from "../ipc/result.ts";
import { jsonResponse } from "../ipc/result.ts";
import { compiledExecutable } from "../runtime/executables.ts";

const RESOURCE_TYPES = new Set([
	"document",
	"stylesheet",
	"image",
	"media",
	"font",
	"script",
	"texttrack",
	"xhr",
	"fetch",
	"eventsource",
	"websocket",
	"manifest",
	"other",
]);

export function resourceTypes(value: string) {
	const types = new Set(
		value
			.toLowerCase()
			.split(",")
			.map((type) => type.trim()),
	);
	return [...types].every((type) => RESOURCE_TYPES.has(type))
		? types
		: undefined;
}

function statusRange(value: string): [number, number] | undefined {
	if (/^[1-5][xX]{2}$/.test(value)) {
		const start = Number(value[0]) * 100;
		return [start, start + 99];
	}
	if (!/^[1-5][0-9]{2}(-[1-5][0-9]{2})?$/.test(value)) return;
	const [first, second = first] = value.split("-");
	const start = Number(first);
	const end = Number(second);
	if (start <= end) return [start, end];
}

type RequestFilters = {
	filter?: string;
	type?: string;
	method?: string;
	status?: string;
	clear: boolean;
};

function formatRequest(entry: NetworkRequest) {
	return [
		entry.id,
		`[${entry.state}:${entry.status ?? "-"}]`,
		entry.method,
		entry.resourceType,
		entry.url,
	].join(" ");
}

export function prepareRequestFilters(filters: RequestFilters) {
	if (
		filters.clear &&
		[filters.filter, filters.type, filters.method, filters.status].some(
			(value) => value !== undefined,
		)
	)
		throw new Error(t("commands.network.useClearWithoutFilters"));
	let urlPattern: RegExp | undefined;
	try {
		if (filters.filter) urlPattern = new RegExp(filters.filter);
	} catch {
		throw new Error(t("commands.network.expectedUrlRegularExpression"));
	}
	const types =
		filters.type === undefined ? undefined : resourceTypes(filters.type);
	if (filters.type !== undefined && !types)
		throw new Error(t("commands.network.invalidResourceTypeList"));
	const range =
		filters.status === undefined ? undefined : statusRange(filters.status);
	if (filters.status !== undefined && !range)
		throw new Error(t("commands.network.expectedAnHttpStatusClassXx"));
	return {
		urlPattern,
		clear: filters.clear,
		types,
		range,
		method: httpMethod(filters.method),
	};
}

export function httpMethod(value?: string) {
	if (value !== undefined && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value))
		throw new Error(t("commands.network.expectedAnHttpMethod"));
	return value?.toUpperCase();
}

async function filterRequestUrls(
	requests: NetworkRequest[],
	pattern: RegExp,
	signal?: AbortSignal,
): Promise<NetworkRequest[]> {
	signal?.throwIfAborted();
	const worker = new Worker(
		compiledExecutable
			? "/$bunfs/root/network-filter-worker.js"
			: new URL("./network-filter-worker.ts", import.meta.url),
		{ smol: true },
	);
	const { promise, resolve, reject } = Promise.withResolvers<boolean[]>();
	const cancel = () => reject(signal?.reason);
	const fail = () => reject(new Error(t("commands.network.urlFilterFailed")));
	try {
		worker.onmessage = ({ data }: MessageEvent<boolean[]>) => resolve(data);
		worker.onerror = (event) => {
			event.preventDefault();
			fail();
		};
		worker.onmessageerror = fail;
		worker.addEventListener("close", fail, { once: true });
		signal?.addEventListener("abort", cancel, { once: true });
		worker.postMessage({ pattern, urls: requests.map(({ url }) => url) });
		const matches = await promise;
		signal?.throwIfAborted();
		return requests.filter((_, index) => matches[index]);
	} finally {
		signal?.removeEventListener("abort", cancel);
		worker.terminate();
	}
}

export async function listNetwork(
	diagnostics: PageDiagnostics,
	{
		urlPattern,
		clear,
		types,
		range,
		method,
	}: ReturnType<typeof prepareRequestFilters>,
	json?: boolean,
	signal?: AbortSignal,
): Promise<Response> {
	if (clear) {
		diagnostics.clearRequests();
		return json
			? jsonResponse([])
			: { ok: true, data: t("commands.network.networkRequestsCleared") };
	}
	const candidates = diagnostics
		.list()
		.filter(
			(entry) =>
				(!types || types.has(entry.resourceType)) &&
				(!method || method === entry.method) &&
				(!range ||
					(entry.status !== undefined &&
						entry.status >= range[0] &&
						entry.status <= range[1])),
		);
	const matches =
		urlPattern && candidates.length
			? await filterRequestUrls(candidates, urlPattern, signal)
			: candidates;
	return json
		? jsonResponse(matches)
		: {
				ok: true,
				data:
					matches.map(formatRequest).join(String.fromCharCode(10)) ||
					t("commands.network.noMatchingRequests"),
			};
}

export async function networkDetail(
	diagnostics: PageDiagnostics,
	id: string,
	mode: ContentMode = "none",
): Promise<Response> {
	const entry = diagnostics.detail(id);
	if (!entry) return unavailableRequest(diagnostics, id);
	if (mode === "none") return jsonResponse(entry, 2);
	const body = await diagnostics.readBody(entry, mode);
	const responseBodyHint =
		!body &&
		entry.state === "complete" &&
		diagnostics.response(id) &&
		entry.method !== "HEAD" &&
		hasResponseBody(entry.status) &&
		(mode === "all" ||
			isTextualResponse(responseMimeType(entry.responseHeaders)))
			? t("commands.network.responseBodyHint", { id })
			: undefined;
	return jsonResponse(
		{ ...entry, responseBody: body ?? null, responseBodyHint },
		2,
	);
}

function hasResponseBody(status = 0) {
	return status >= 200 && status !== 204 && status !== 304;
}

export type NetworkPart =
	| "request-headers"
	| "response-headers"
	| "request-body"
	| "response-body";

type PartOptions = {
	json?: boolean;
	filename?: string;
	signal?: AbortSignal;
};

async function partResult(
	value: string | Buffer | undefined,
	{ json, filename, signal }: PartOptions,
	extension = "bin",
): Promise<Response> {
	if (value === undefined) {
		return json ? jsonResponse(null) : { ok: true, data: "" };
	}
	if (typeof value === "string" && !filename) {
		return json ? jsonResponse(value) : { ok: true, data: value };
	}
	const path =
		filename ??
		defaultArtifactPath(artifactDirectory("exports"), "response", extension);
	const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
	await writeArtifact(path, bytes, signal);
	return json ? jsonResponse({ path }) : { ok: true, data: path };
}

function responseExtension(mime: string): string {
	const subtype = mime.split("/")[1]?.split("+").at(-1);
	if (subtype === "jpeg") return "jpg";
	if (subtype === "octet-stream") return "bin";
	return subtype?.replace(/[^a-z0-9]/g, "").slice(0, 32) || "bin";
}

export async function networkPart(
	diagnostics: PageDiagnostics,
	id: string,
	part: NetworkPart,
	options: PartOptions,
): Promise<Response> {
	const entry = diagnostics.detail(id);
	if (!entry) return unavailableRequest(diagnostics, id);
	switch (part) {
		case "request-headers":
		case "response-headers": {
			const headers =
				part === "request-headers"
					? entry.requestHeaders
					: entry.responseHeaders;
			if (options.json && !options.filename) return jsonResponse(headers);
			const data = headers
				.map(({ name, value }) => `${name}: ${value}`)
				.join("\n");
			return partResult(data, options);
		}
		case "request-body":
			return partResult(diagnostics.readRequestBody(id), options);
		case "response-body": {
			const response = diagnostics.response(id);
			if (!response || !hasResponseBody(entry.status)) {
				return partResult(undefined, options);
			}
			const mime = responseMimeType(entry.responseHeaders);
			if (mime === "text/event-stream" && entry.state === "pending") {
				return {
					ok: false,
					code: "RESPONSE_STREAM_OPEN",
					error: t("commands.network.responseStreamOpen"),
				};
			}
			const body = await readResponseBytes(response, options.signal);
			if (body && isTextualResponse(mime)) {
				return partResult(body.toString("utf8"), options);
			}
			return partResult(
				body?.length ? body : undefined,
				options,
				responseExtension(mime),
			);
		}
	}
}

export function networkFrames(
	diagnostics: PageDiagnostics,
	id: string,
	direction: "sent" | "received" | undefined,
	content: ContentMode,
): Response {
	const entry = diagnostics.detail(id);
	if (!entry) return unavailableRequest(diagnostics, id);
	if (!entry.socket)
		return {
			ok: false,
			code: "NOT_WEBSOCKET",
			error: t("commands.network.notWebSocket"),
		};
	return jsonResponse(diagnostics.sockets.read(entry, direction, content), 2);
}

function unavailableRequest(
	diagnostics: PageDiagnostics,
	id: string,
): Response {
	const expired = diagnostics.wasRecorded(id);
	return {
		ok: false,
		code: expired ? "REQUEST_EVICTED" : "REQUEST_NOT_FOUND",
		error: expired
			? t("commands.network.requestNoLongerRetained")
			: t("commands.network.unknownRequestIdThisTab"),
	};
}
