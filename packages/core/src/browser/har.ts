import { setTimeout as delay } from "node:timers/promises";
import type { Request, Response } from "playwright";
import { writeRecord } from "../storage/files.ts";
import type { RequestDetail } from "./page-diagnostics.ts";
import {
	bodySize,
	type CapturedBody,
	type ContentMode,
	findHeader,
	type Header,
	readResponseBody,
	responseContent,
} from "./response-content.ts";

const MAX_ENTRIES = 500;
const MAX_TOTAL_BODY = 2 * 1024 * 1024;
const MAX_READS = 4;

type Entry = {
	detail: RequestDetail;
	response?: Response;
	content?: CapturedBody;
};

type Outcome = ReturnType<typeof harEntry>;

function harEntry({ detail, content }: Entry) {
	const url = URL.parse(detail.url);
	const queryString = url
		? Array.from(url.searchParams, ([name, value]) => ({ name, value }))
		: [];
	const size = bodySize(detail.responseHeaders);
	return {
		startedDateTime: new Date(detail.timestamp).toISOString(),
		time: detail.durationMs ?? 0,
		request: {
			method: detail.method,
			url: detail.url,
			httpVersion: "",
			headers: detail.requestHeaders,
			queryString,
			cookies: [],
			headersSize: -1,
			bodySize: -1,
		},
		response: {
			status: detail.status ?? 0,
			statusText: "",
			httpVersion: "",
			headers: detail.responseHeaders,
			cookies: [],
			content: {
				size: size < 0 ? 0 : size,
				mimeType:
					findHeader(detail.responseHeaders, "content-type") ??
					"application/octet-stream",
				...content,
			},
			redirectURL: "",
			headersSize: -1,
			bodySize: size,
		},
		cache: {},
		timings: { send: 0, wait: detail.durationMs ?? 0, receive: 0 },
		_boathook: {
			id: detail.id,
			resourceType: detail.resourceType,
			state: detail.state,
			failure: detail.failure,
		},
	};
}

export class HarCapture {
	private readonly entries: Entry[] = [];
	private readonly pending = new WeakMap<Request, Entry>();
	private readonly reads = new Set<Promise<void>>();
	private reservedBytes = 0;
	private dropped = 0;
	private stopped = false;
	private canceled = false;
	private frozen?: Outcome[];

	constructor(private readonly mode: ContentMode) {}

	start(request: Request, detail: RequestDetail) {
		if (this.stopped) return;
		if (this.entries.length >= MAX_ENTRIES) {
			this.dropped++;
			return;
		}
		const entry = { detail };
		this.entries.push(entry);
		this.pending.set(request, entry);
	}

	response(request: Request, response: Response, headers: Header[]) {
		if (this.stopped) return;
		const entry = this.pending.get(request);
		if (!entry) return;
		entry.detail.status = response.status();
		entry.detail.responseHeaders = headers;
		if (this.mode !== "none") entry.response = response;
	}

	finish(request: Request, failure?: string) {
		if (this.stopped) return;
		const entry = this.pending.get(request);
		if (!entry) return;
		this.pending.delete(request);
		entry.detail.state = failure ? "failed" : "complete";
		entry.detail.failure = failure;
		entry.detail.durationMs = Date.now() - entry.detail.timestamp;
		const response = entry.response;
		entry.response = undefined;
		if (!failure && response) this.readBody(entry, response);
	}

	private readBody(entry: Entry, response: Response) {
		const content = responseContent(entry.detail.responseHeaders, this.mode);
		if (
			!content ||
			this.reads.size >= MAX_READS ||
			this.reservedBytes + content.size > MAX_TOTAL_BODY
		)
			return;
		this.reservedBytes += content.size;
		const work = readResponseBody(response, content).then((body) => {
			if (!this.canceled && !this.frozen) entry.content = body;
		});
		this.reads.add(work);
		void work.finally(() => this.reads.delete(work));
	}

	async export(path: string, signal?: AbortSignal) {
		this.stopped = true;
		if (!this.frozen) {
			await Promise.race([
				Promise.all(this.reads),
				delay(500, undefined, { signal, ref: false }),
			]);
			if (this.canceled) throw new Error("HAR capture was canceled.");
			this.frozen = this.entries.map(harEntry);
			this.entries.length = 0;
		}
		signal?.throwIfAborted();
		await writeRecord(path, {
			log: {
				version: "1.2",
				creator: { name: "boathook", version: "1" },
				entries: this.frozen,
				_boathook: { content: this.mode, dropped: this.dropped },
			},
		});
		return { path, entries: this.frozen.length, dropped: this.dropped };
	}

	cancel() {
		this.stopped = true;
		this.canceled = true;
		this.entries.length = 0;
	}
}
