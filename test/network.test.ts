import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CDPSession, Page, Request } from "playwright";
import { PageActivity } from "../packages/core/src/browser/activity.ts";
import { PageDiagnostics } from "../packages/core/src/browser/page-diagnostics.ts";
import {
	listNetwork,
	networkDetail,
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
				"http://user:password@fixture.test/api?token=test-secret#fragment",
			method: () => "GET",
			resourceType: () => "fetch",
			headers: () => ({ authorization: "test-secret" }),
			failure: () => null,
			...overrides,
		};
		page.emit("request", request);
		if (status) {
			page.emit("response", {
				request: () => request,
				status: () => status,
				headers: () => ({ "set-cookie": "test-secret" }),
			});
			page.emit("requestfinished", request);
		}
		return request;
	};
	return { page, diagnostics, send };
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
		popup.diagnostics.clearRequests();
		popup.page.emit("requestfailed", request);
		expect(popup.diagnostics.list()).toEqual([]);
		expect(observation.forPage(popup.diagnostics)?.summary(0)).toMatchObject({
			requests: 1,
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

	test("combines status, URL, method and resource type without draining or exposing secrets", async () => {
		const { diagnostics, send } = fixture();
		send({}, 404);
		send({ method: () => "POST" }, 404);
		send({ resourceType: () => "image" }, 404);
		send({}, 200);
		const filters = {
			filter: "/api",
			method: "get",
			type: "xhr,fetch",
			status: "4xx",
			clear: false,
		};
		const expected = diagnostics.list()[0];
		for (const status of ["4xx", "404", "400-499"]) {
			expect(
				listNetwork(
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
		expect(() => prepareRequestFilters({ ...filters, clear: true })).toThrow(
			"without filters",
		);
		expect(expected?.url).toBe("http://fixture.test/api?token=%5Bredacted%5D");
		const detail = await networkDetail(diagnostics, expected?.id ?? "");
		expect(JSON.stringify(detail)).not.toContain("test-secret");
		expect(detail).toMatchObject({
			ok: true,
			data: { state: "complete", status: 404 },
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
		const last = diagnostics.list().at(-1)?.id ?? "";
		expect(
			listNetwork(diagnostics, prepareRequestFilters({ clear: true }), true),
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
});
