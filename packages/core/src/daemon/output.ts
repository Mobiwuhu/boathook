import { randomUUID } from "node:crypto";
import { commandText, type Response } from "../ipc/result.ts";

const retentionMs = 60_000;
const maxEntries = 8;
const maxBytes = 4 * 1024 * 1024;

type Entry = {
	response: Response;
	bytes: number;
	expiresAt: number;
	timer: ReturnType<typeof setTimeout>;
	pageText: boolean;
};

function contentWindow(data: string, offset: number, budget = Infinity) {
	let start = 0;
	let end = 0;
	let characters = 0;
	for (const character of data) {
		if (characters < offset) start += character.length;
		if (characters - offset < budget) end += character.length;
		characters++;
	}
	return { characters, data: data.slice(start, end) };
}

function printable(response: Response) {
	if (response.ok) return commandText(response);
	return response.report
		? `${commandText(response.report)}\n${response.error}`
		: response.error;
}

export function createOutputStore(expirationMs = retentionMs) {
	const entries = new Map<string, Entry>();
	let retainedBytes = 0;

	function forget(token: string) {
		const entry = entries.get(token);
		if (!entry) return;
		clearTimeout(entry.timer);
		retainedBytes -= entry.bytes;
		entries.delete(token);
	}

	function retain(response: Response, pageText: boolean) {
		const serialized = JSON.stringify(response);
		const bytes = Buffer.byteLength(serialized);
		if (bytes > maxBytes) return undefined;
		while (entries.size >= maxEntries || retainedBytes + bytes > maxBytes) {
			const oldest = entries.keys().next().value;
			if (oldest === undefined) break;
			forget(oldest);
		}
		const token = randomUUID();
		const timer = setTimeout(() => forget(token), expirationMs);
		timer.unref();
		entries.set(token, {
			response: JSON.parse(serialized),
			expiresAt: performance.now() + expirationMs,
			bytes,
			timer,
			pageText,
		});
		retainedBytes += bytes;
		return token;
	}

	function project(
		response: Response,
		pageText: boolean,
		offset: number,
		budget?: number,
		previousToken?: string,
	): Response {
		if (budget === undefined && offset === 0) return response;
		const text = pageText && response.ok && response.format !== "json";
		const input = printable(response);
		const window = contentWindow(input, offset, text ? budget : undefined);
		if (offset > window.characters || (!text && offset !== 0))
			return {
				ok: false,
				code: "INVALID_OUTPUT_OFFSET",
				error: "Output offset is outside the stored result.",
				exitCode: 2,
			};
		if (offset === 0 && (budget === undefined || window.characters <= budget))
			return response;
		const end = text
			? Math.min(offset + (budget ?? Infinity), window.characters)
			: 0;
		const more = end < window.characters;
		const token = more ? (previousToken ?? retain(response, text)) : undefined;
		const output = {
			truncated: true as const,
			characters: window.characters,
			start: offset,
			end,
			...(token && { next: { token, offset: end } }),
			...(!text && { atomic: true as const }),
		};
		if (!response.ok)
			return {
				...response,
				error: "Command failed. The diagnostic exceeds the output budget.",
				report: undefined,
				output,
			};
		const excerpt = text ? window.data : "";
		return response.format === "json"
			? { ...response, data: null, output }
			: { ...response, data: excerpt, output };
	}

	return {
		limit(response: Response, pageText: boolean, budget?: number): Response {
			return project(response, pageText, 0, budget);
		},
		read(token: string, offset: number, budget?: number): Response {
			const entry = entries.get(token);
			if (!entry || entry.expiresAt <= performance.now()) {
				forget(token);
				return {
					ok: false,
					code: "OUTPUT_NOT_FOUND",
					error: "Output is unavailable in this session. It may have expired.",
					exitCode: 2,
				};
			}
			return project(entry.response, entry.pageText, offset, budget, token);
		},
	};
}
