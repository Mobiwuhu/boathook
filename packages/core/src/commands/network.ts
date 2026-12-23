import { t } from "@boathook/i18n";
import type {
	NetworkRequest,
	PageDiagnostics,
} from "../browser/page-diagnostics.ts";
import type { ContentMode } from "../browser/response-content.ts";
import type { Response } from "../ipc/result.ts";
import { jsonResponse } from "../ipc/result.ts";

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
	const types =
		filters.type === undefined ? undefined : resourceTypes(filters.type);
	if (filters.type !== undefined && !types)
		throw new Error(t("commands.network.invalidResourceTypeList"));
	const range =
		filters.status === undefined ? undefined : statusRange(filters.status);
	if (filters.status !== undefined && !range)
		throw new Error(t("commands.network.expectedAnHttpStatusClassXx"));
	const method = filters.method?.toUpperCase();
	if (
		filters.method !== undefined &&
		!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(filters.method)
	)
		throw new Error(t("commands.network.expectedAnHttpMethod"));
	return { filter: filters.filter, clear: filters.clear, types, range, method };
}

export function listNetwork(
	diagnostics: PageDiagnostics,
	{
		filter,
		clear,
		types,
		range,
		method,
	}: ReturnType<typeof prepareRequestFilters>,
	json?: boolean,
): Response {
	if (clear) diagnostics.clearRequests();
	const matches = diagnostics
		.list()
		.filter(
			(entry) =>
				entry.url.includes(filter ?? "") &&
				(!types || types.has(entry.resourceType)) &&
				(!method || method === entry.method) &&
				(!range ||
					(entry.status !== undefined &&
						entry.status >= range[0] &&
						entry.status <= range[1])),
		);
	return json
		? jsonResponse(matches)
		: {
				ok: true,
				data:
					matches.map(formatRequest).join(String.fromCharCode(10)) ||
					(clear
						? t("commands.network.networkRequestsCleared")
						: t("commands.network.noMatchingRequests")),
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
	return jsonResponse({ ...entry, responseBody: body ?? null }, 2);
}

export type NetworkPart =
	| "request-headers"
	| "response-headers"
	| "request-body"
	| "response-body";

export async function networkPart(
	diagnostics: PageDiagnostics,
	id: string,
	part: NetworkPart,
	json?: boolean,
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
			if (json) return jsonResponse(headers);
			const data = headers
				.map(({ name, value }) => `${name}: ${value}`)
				.join("\n");
			return { ok: true, data };
		}
		case "request-body": {
			const text = diagnostics.readRequestBody(id);
			return json ? jsonResponse(text) : { ok: true, data: text ?? "" };
		}
		case "response-body": {
			const body = await diagnostics.readBody(entry, "all");
			return json || body?.encoding
				? jsonResponse(body)
				: { ok: true, data: body?.text ?? "" };
		}
	}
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
