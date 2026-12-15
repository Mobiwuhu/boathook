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

function invalid(error: string): Response {
	return { ok: false, error, code: "INVALID_ARGUMENTS", exitCode: 2 };
}

function formatRequest(entry: NetworkRequest) {
	return [
		entry.id,
		`[${entry.state}:${entry.status ?? "-"}]`,
		entry.method,
		entry.resourceType,
		entry.url,
	].join(" ");
}

export function listNetwork(
	diagnostics: PageDiagnostics,
	filters: RequestFilters,
	json?: boolean,
): Response {
	if (
		filters.clear &&
		[filters.filter, filters.type, filters.method, filters.status].some(
			(value) => value !== undefined,
		)
	)
		return invalid("Use --clear without filters.");
	const types =
		filters.type === undefined ? undefined : resourceTypes(filters.type);
	if (filters.type !== undefined && !types)
		return invalid("Invalid resource type list.");
	const range =
		filters.status === undefined ? undefined : statusRange(filters.status);
	if (filters.status !== undefined && !range)
		return invalid("Expected an HTTP status, class (2xx), or range (400-499).");
	const method = filters.method?.toUpperCase();
	if (method === "") return invalid("Expected an HTTP method.");
	if (filters.clear) diagnostics.clearRequests();
	const matches = diagnostics
		.list()
		.filter(
			(entry) =>
				entry.url.includes(filters.filter ?? "") &&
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
					(filters.clear
						? "Network requests cleared."
						: "No matching requests."),
			};
}

export async function networkDetail(
	diagnostics: PageDiagnostics,
	id: string,
	mode: ContentMode = "none",
): Promise<Response> {
	const entry = diagnostics.detail(id);
	if (entry) {
		if (mode === "none") return jsonResponse(entry, 2);
		const body = await diagnostics.readBody(entry, mode);
		return jsonResponse({ ...entry, responseBody: body ?? null }, 2);
	}
	const expired = diagnostics.wasRecorded(id);
	return {
		ok: false,
		code: expired ? "REQUEST_EVICTED" : "REQUEST_NOT_FOUND",
		error: expired
			? "Request is no longer retained."
			: "Unknown request ID for this tab.",
	};
}

export function listErrors(
	diagnostics: PageDiagnostics,
	clear: boolean,
	json?: boolean,
): Response {
	const errors = diagnostics.pageErrors(clear);
	return json
		? jsonResponse(errors)
		: {
				ok: true,
				data:
					errors.map(({ message }) => message).join(String.fromCharCode(10)) ||
					"No uncaught page errors.",
			};
}
