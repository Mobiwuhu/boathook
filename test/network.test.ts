import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CDPSession, Page, Request, Response } from "playwright";
import { PageActivity } from "../packages/core/src/browser/activity.ts";
import { PageDiagnostics } from "../packages/core/src/browser/page-diagnostics.ts";
import { readResponseBytes } from "../packages/core/src/browser/response-content.ts";
import {
	listNetwork,
	networkDetail,
	networkPart,
	prepareRequestFilters,
} from "../packages/core/src/commands/network.ts";

function fixture() {
	const page = new EventEmitter();
	const client = new EventEmitter();
	const diagnostics = new PageDiagnostics();
	diagnostics.attach(
		page as unknown as Page,
		client as unknown as CDPSession,
		true,
	);
	const send = (overrides: Partial<Request> = {}, status?: number) => {
		const request = {
			url: () =>
				"http://user:password@fixture.test/api?token=test-url-secret#fragment",
			method: () => "GET",
			resourceType: () => "fetch",
			headers: () => ({ authorization: "test-secret" }),
			postData: () => null,
			failure: () => null,
			...overrides,
		};
		page.emit("request", request);
		if (status) {
			page.emit("response", {
				request: () => request,
				status: () => status,
				headers: () => ({ "x-tt-logid": "test-logid" }),
			});
			page.emit("requestfinished", request);
		}
		return request;
	};
	return { page, client, diagnostics, send };
}

describe("network request history", () => {
	test("observation waits for a first request delivered after the action resolves", async () => {
		const { page, diagnostics, send } = fixture();
		const activity = new PageActivity(diagnostics);
		const observation = activity
			.settle(new AbortController().signal)
			.then((waited) => activity.summary(waited));
		const request = send();
		await Promise.resolve();
		page.emit("requestfinished", request);
		expect(await observation).toMatchObject({
			requests: 1,
			settled: true,
			pending: [],
		});
	});

	test("observation keeps only the first twenty history IDs without retaining request bodies or aliasing later events", () => {
		const { diagnostics, send } = fixture();
		const activity = new PageActivity(diagnostics);
		send({ postData: () => "sensitive" }, 200);
		const first = activity.summary(0);
		for (let i = 1; i < 20; i++) send({}, 200);
		const ids = diagnostics.list().map((entry) => entry.id);
		expect(activity.summary(0)).toMatchObject({
			requests: 20,
			requestIds: ids,
			truncated: false,
		});
		send({}, 503);
		expect(activity.summary(0)).toMatchObject({
			requests: 21,
			requestIds: ids,
			truncated: true,
			failed: [{ status: 503 }],
		});
		expect(first).toMatchObject({
			requests: 1,
			requestIds: [ids[0]],
			truncated: false,
			failed: [],
		});
		expect(JSON.stringify(first)).not.toMatch(
			/sensitive|test-secret|test-url-secret/,
		);
		activity.dispose();
	});

	test("the initial quiet interval respects the observation deadline", async () => {
		const activity = new PageActivity(fixture().diagnostics);
		const controller = new AbortController();
		const observation = activity.settle(controller.signal);
		controller.abort();
		await expect(observation).rejects.toMatchObject({ name: "AbortError" });
	});

	test("clearing history keeps observations live and closing a popup releases only its listeners", () => {
		const opener = fixture();
		const popup = fixture();
		const observation = new PageActivity(opener.diagnostics);
		observation.watchPopup(popup.diagnostics);
		const request = popup.send();
		const id = popup.diagnostics.list()[0].id;
		popup.diagnostics.clearRequests();
		popup.page.emit("requestfailed", request);
		expect(popup.diagnostics.list()).toEqual([]);
		expect(observation.forPage(popup.diagnostics)?.summary(0)).toMatchObject({
			requests: 1,
			requestIds: [id],
			truncated: false,
			pending: [],
			failed: [{ method: "GET", url: "/api" }],
		});
		expect(observation.summary(0).requests).toBe(0);
		popup.diagnostics.close();
		expect(popup.diagnostics.activity).toBeUndefined();
		expect(popup.page.listenerCount("requestfailed")).toBe(0);
		opener.send({}, 204);
		expect(observation.summary(0).requests).toBe(1);
		observation.dispose();
		expect(opener.diagnostics.activity).toBeUndefined();
		expect(opener.diagnostics.list()).toHaveLength(1);
	});

	test("filters history without draining it and preserves recorded header values", async () => {
		const { diagnostics, send } = fixture();
		const requestHeaders = Array.from({ length: 65 }, (_, index) => ({
			name: `x-test-${index}`,
			value: `value-${index}`,
		}));
		requestHeaders.push({ name: "x-context", value: "x".repeat(300) });
		send(
			{
				headers: () =>
					Object.fromEntries(
						requestHeaders.map(({ name, value }) => [name, value]),
					),
				postData: () => "fixture request",
			},
			404,
		);
		send({ method: () => "POST" }, 404);
		send({ resourceType: () => "image" }, 404);
		send({ url: () => "http://fixture.test/assets" }, 404);
		send({}, 200);
		const filters = {
			filter: "/ap[i](?:\\?|$)",
			method: "get",
			type: "xhr,fetch",
			status: "4xx",
			clear: false,
		};
		const expected = diagnostics.list()[0];
		for (const status of ["4xx", "404", "400-499"]) {
			expect(
				await listNetwork(
					diagnostics,
					prepareRequestFilters({ ...filters, status }),
					true,
				),
			).toMatchObject({ ok: true, data: [expected] });
		}
		expect(() =>
			prepareRequestFilters({ ...filters, status: "499-400" }),
		).toThrow("HTTP status");
		expect(() =>
			prepareRequestFilters({ ...filters, type: "fetch,invalid" }),
		).toThrow("resource type");
		expect(() =>
			prepareRequestFilters({ ...filters, method: "GET POST" }),
		).toThrow("HTTP method");
		expect(() => prepareRequestFilters({ ...filters, filter: "[" })).toThrow(
			"valid URL regular expression",
		);
		expect(() => prepareRequestFilters({ ...filters, clear: true })).toThrow(
			"without filters",
		);
		expect(expected?.url).toBe("http://fixture.test/api?token=%5Bredacted%5D");
		const detail = await networkDetail(diagnostics, expected?.id ?? "");
		expect(JSON.stringify(detail)).not.toContain("test-url-secret");
		expect(detail).toMatchObject({
			ok: true,
			data: {
				state: "complete",
				status: 404,
				requestHeaders,
				responseHeaders: [{ name: "x-tt-logid", value: "test-logid" }],
			},
		});
		expect(JSON.stringify(detail)).not.toContain("fixture request");
		expect(
			await networkPart(diagnostics, expected?.id ?? "", "request-body", {
				json: true,
			}),
		).toMatchObject({ ok: true, data: "fixture request" });
	});

	test("cancels URL filtering and can match the same history afterward", async () => {
		const { diagnostics, send } = fixture();
		send();
		send({ url: () => "http://fixture.test/projects" });
		send({ url: () => "http://fixture.test/assets" });
		const filters = prepareRequestFilters({
			filter: "/(api|projects)(?:\\?|$)",
			clear: false,
		});
		const controller = new AbortController();
		const listing = listNetwork(diagnostics, filters, true, controller.signal);
		controller.abort();
		await expect(listing).rejects.toMatchObject({ name: "AbortError" });
		expect(await listNetwork(diagnostics, filters, true)).toMatchObject({
			ok: true,
			data: diagnostics.list().slice(0, 2),
		});
	});

	test("tracks completion and distinguishes evicted or cleared IDs from missing IDs", async () => {
		const { page, diagnostics, send } = fixture();
		const request = send({ failure: () => ({ errorText: "net::ERR_FAILED" }) });
		const id = diagnostics.list()[0]?.id ?? "";
		expect(await networkDetail(diagnostics, id)).toMatchObject({
			ok: true,
			data: { state: "pending" },
		});
		page.emit("requestfailed", request);
		expect(await networkDetail(diagnostics, id)).toMatchObject({
			ok: true,
			data: { state: "failed", failure: "net::ERR_FAILED" },
		});
		for (let i = 0; i < 500; i++) send();
		expect(diagnostics.list()).toHaveLength(500);
		expect(await networkDetail(diagnostics, id)).toMatchObject({
			ok: false,
			code: "REQUEST_EVICTED",
		});
		expect(await networkDetail(diagnostics, `${id}9999`)).toMatchObject({
			ok: false,
			code: "REQUEST_NOT_FOUND",
		});
		expect(
			await networkPart(diagnostics, id, "response-headers", { json: true }),
		).toMatchObject({ ok: false, code: "REQUEST_EVICTED" });
		expect(
			await networkPart(diagnostics, `${id}9999`, "request-body", {
				json: true,
			}),
		).toMatchObject({ ok: false, code: "REQUEST_NOT_FOUND" });
		const uploadedBody = "x".repeat(70 * 1024);
		send({ postData: () => uploadedBody }, 200);
		const upload = diagnostics.list().at(-1)?.id ?? "";
		expect(
			await networkPart(diagnostics, upload, "request-body", { json: true }),
		).toMatchObject({ ok: true, data: uploadedBody });
		const last = diagnostics.list().at(-1)?.id ?? "";
		expect(
			await listNetwork(
				diagnostics,
				prepareRequestFilters({ clear: true }),
				true,
			),
		).toMatchObject({
			ok: true,
			data: [],
		});
		expect(await networkDetail(diagnostics, last)).toMatchObject({
			ok: false,
			code: "REQUEST_EVICTED",
		});
		diagnostics.close();
		expect(page.listenerCount("request")).toBe(0);
	});

	test("cancels a response read while the browser is still waiting for the body", async () => {
		const controller = new AbortController();
		const pending = Promise.withResolvers<Buffer>();
		const response = { body: () => pending.promise } as unknown as Response;
		const read = readResponseBytes(response, controller.signal);
		controller.abort();
		await expect(read).rejects.toMatchObject({ name: "AbortError" });
		pending.resolve(Buffer.from("late body"));
	});
});

test("WS history preserves one ID per handshake, respects the tab budget and detaches on close", () => {
	const client = new EventEmitter();
	const page = new EventEmitter();
	const diagnostics = new PageDiagnostics();
	diagnostics.attach(
		page as unknown as Page,
		client as unknown as CDPSession,
		true,
	);
	for (const requestId of ["one", "two"]) {
		client.emit("Network.webSocketCreated", {
			requestId,
			url: "wss://example.test/ws?token=secret",
		});
		client.emit("Network.webSocketWillSendHandshakeRequest", {
			requestId,
			request: { headers: { "sec-websocket-version": "13" } },
		});
		client.emit("Network.webSocketHandshakeResponseReceived", {
			requestId,
			response: { status: 101, headers: { "x-tt-logid": requestId } },
		});
	}
	const [one, two] = diagnostics.list();
	expect(one.id).not.toBe(two.id);
	expect(one.url).not.toContain("secret");
	const record = diagnostics.detail(one.id);
	if (!record) throw new Error("missing socket record");
	expect(record.responseHeaders).toEqual([
		{ name: "x-tt-logid", value: "one" },
	]);
	const frame = (payloadData: string) =>
		client.emit("Network.webSocketFrameReceived", {
			requestId: "one",
			response: { opcode: 1, payloadData },
		});
	for (let i = 0; i <= 1000; i++) frame("x");
	const list = diagnostics.sockets.read(record, undefined, "none");
	expect(list.frames).toHaveLength(1000);
	expect(list.frames[0]).toMatchObject({
		seq: 2,
		bytes: 1,
		content: undefined,
	});
	expect(list.evicted).toEqual(1);
	expect(two.socket?.received).toEqual(0);
	const large = "x".repeat(1024 * 1024);
	for (let i = 0; i < 5; i++) frame(large);
	frame(`${large}!`);
	const bytes = diagnostics.sockets.read(record, "received", "all");
	expect(bytes.evicted).toEqual(1002);
	expect(bytes.frames.at(-1)).toMatchObject({
		truncated: true,
		content: undefined,
		bytes: large.length + 1,
	});
	client.emit("Network.webSocketClosed", { requestId: "one" });
	expect(record.socket?.state).toBe("closed");
	diagnostics.clearRequests();
	expect(
		diagnostics.sockets.read(record, undefined, "text").frames,
	).toHaveLength(0);
	diagnostics.close();
	expect(client.listenerCount("Network.webSocketCreated")).toBe(0);
});

test("clearing history forgets old payloads but keeps open and connecting sockets observable", async () => {
	const { client, diagnostics, send } = fixture();
	send({}, 200);
	for (const requestId of ["open", "connecting", "closed"])
		client.emit("Network.webSocketCreated", {
			requestId,
			url: "wss://example.test/ws",
		});
	client.emit("Network.webSocketHandshakeResponseReceived", {
		requestId: "open",
		response: { status: 101, headers: { secret: "before" } },
	});
	client.emit("Network.webSocketClosed", { requestId: "closed" });
	const frame = (requestId: string, payloadData: string) =>
		client.emit("Network.webSocketFrameSent", {
			requestId,
			response: { opcode: 1, payloadData },
		});
	frame("open", "before");
	const [, open, connecting] = diagnostics.list();
	diagnostics.clearRequests();
	expect(diagnostics.list().map((r) => r.id)).toEqual([open.id, connecting.id]);
	expect(diagnostics.detail(open.id)?.responseHeaders).toEqual([]);
	for (const [key, id] of [
		["open", open.id],
		["connecting", connecting.id],
	]) {
		frame(key, "after");
		const record = diagnostics.detail(id);
		if (!record) throw Error("missing record");
		const result = diagnostics.sockets.read(record, undefined, "text");
		expect(result.sent).toBe(1);
		expect(result.frames.map((f) => f.content)).toEqual(["after"]);
	}
	diagnostics.close();
	expect(diagnostics.list()).toEqual([]);
});

test("only a new main document retires direct sockets when Chrome omits the close event", () => {
	const { client, diagnostics } = fixture();
	const requestId = "before";
	client.emit("Network.webSocketCreated", {
		requestId,
		url: "wss://example.test/ws",
	});
	client.emit("Network.webSocketHandshakeResponseReceived", {
		requestId,
		response: { status: 101, headers: {} },
	});
	const [original] = diagnostics.list();
	client.emit("Page.navigatedWithinDocument", { frameId: "main" });
	client.emit("Page.frameNavigated", {
		frame: { id: "child", parentId: "main" },
	});
	expect(original.socket?.state).toBe("open");
	client.emit("Page.frameNavigated", { frame: { id: "main" } });
	expect(original.socket?.state).toBe("closed");
	client.emit("Network.webSocketFrameSent", {
		requestId,
		response: { opcode: 1, payloadData: "late" },
	});
	expect(original.socket?.sent).toBe(0);
	diagnostics.clearRequests();
	expect(diagnostics.list()).toEqual([]);
	diagnostics.close();
	expect(client.listenerCount("Page.frameNavigated")).toBe(0);
});

test("an empty CDP binary send is ambiguous, unlike a known empty payload", () => {
	const { client, diagnostics } = fixture();
	client.emit("Network.webSocketCreated", {
		requestId: "wire",
		url: "wss://example.test/ws",
	});
	for (const [opcode, payloadData] of [
		[2, ""],
		[1, ""],
		[2, "BwgJ"],
	])
		client.emit("Network.webSocketFrameSent", {
			requestId: "wire",
			response: { opcode, payloadData },
		});
	client.emit("Network.webSocketFrameReceived", {
		requestId: "wire",
		response: { opcode: 2, payloadData: "" },
	});
	const [record] = diagnostics.list();
	const detail = diagnostics.detail(record.id);
	if (!detail) throw new Error("missing socket record");
	const result = diagnostics.sockets.read(detail, undefined, "all");
	expect(result.unavailable).toBe(1);
	expect(result.frames[0]).toMatchObject({
		type: "binary",
		bytes: null,
		unavailable: true,
		content: undefined,
		encoding: undefined,
	});
	expect(result.frames[1]).toMatchObject({
		type: "text",
		bytes: 0,
		content: "",
	});
	expect(result.frames[2]).toMatchObject({
		type: "binary",
		bytes: 3,
		content: "BwgJ",
	});
	expect(result.frames[3]).toMatchObject({
		type: "binary",
		bytes: 0,
		content: "",
	});
	expect(
		diagnostics.sockets.read(detail, undefined, "none").frames[0]?.unavailable,
	).toBe(true);
	diagnostics.close();
});

test("late CDP metadata cannot reopen a failed proxy or change its failure code", () => {
	const { client, diagnostics } = fixture();
	const entry = diagnostics.sockets.open(
		"wss://example.test/ws",
		"handler",
		"r1",
	);
	const proxy = diagnostics.sockets.proxy(entry, () => {});
	const requestId = "wire";
	client.emit("Network.webSocketCreated", {
		requestId,
		url: entry.url,
		initiator: { stack: { callFrames: [{ functionName: proxy.token }] } },
	});
	diagnostics.sockets.finish(entry, "HANDSHAKE_FAILED", 1006);
	proxy.dispose();
	client.emit("Network.webSocketHandshakeResponseReceived", {
		requestId,
		response: { status: 101, headers: {} },
	});
	client.emit("Network.webSocketFrameError", { requestId });
	client.emit("Network.webSocketClosed", { requestId });
	expect(entry).toMatchObject({
		status: 101,
		state: "failed",
		failure: "HANDSHAKE_FAILED",
		socket: { state: "failed", closeCode: 1006 },
	});
	diagnostics.close();
});

test("a live proxy keeps one ordered feed across request eviction and history clear", () => {
	const { client, diagnostics, send } = fixture();
	const record = diagnostics.sockets.open(
		"wss://example.test/push",
		"handler",
		"r1",
	);
	const messages: string[] = [];
	const proxy = diagnostics.sockets.proxy(record, (data) =>
		messages.push(String(data)),
	);
	client.emit("Network.webSocketCreated", {
		requestId: "wire",
		url: record.url,
		initiator: { stack: { callFrames: [{ functionName: proxy.token }] } },
	});
	expect(diagnostics.list()).toHaveLength(1);
	const receive = (payloadData: string) => {
		client.emit("Network.webSocketFrameReceived", {
			requestId: "wire",
			response: { opcode: 1, payloadData },
		});
		proxy.fromDriver(payloadData);
	};
	receive("before");
	for (let n = 0; n < 500; n++) send();
	expect(diagnostics.list()).toHaveLength(500);
	expect(diagnostics.detail(record.id)).toBeUndefined();
	expect(diagnostics.wasRecorded(record.id)).toBe(true);
	receive("evicted");
	diagnostics.clearRequests();
	receive("cleared");
	proxy.dispose();
	receive("late");
	expect(messages).toEqual(["before", "evicted", "cleared"]);
	expect(diagnostics.list()).toEqual([]);
	diagnostics.close();
});
