import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Harness } from "./targets.ts";

export async function checkNetworkCommands({
	run,
	command,
	sessions,
	scratch,
}: Harness) {
	const name = "network-commands";
	sessions.add(name);
	const scope = ["--session", name];
	const cli = (...args: string[]) => run(...scope, ...args);
	const data = async (...args: string[]) =>
		JSON.parse(await run("--json", ...scope, ...args)).data;
	const fail = async (...args: string[]) => {
		const result = await command(["--json", ...scope, ...args]);
		assert.notEqual(result.code, 0, JSON.stringify(result));
		return result.out + result.err;
	};
	const finishers = new Set<() => void>();
	const largeBody = "x".repeat(70 * 1024);
	const compressedBody = JSON.stringify({ data: largeBody });
	const eventBody = "data: fixture event\n\n";
	let networkHits = 0;
	let sharedHits = 0;
	const target = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			networkHits++;
			return new Response("target");
		},
	});
	const startFixture = () =>
		Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const { pathname } = new URL(request.url);
				if (pathname === "/delay") {
					await new Promise<void>((resolve) => finishers.add(resolve));
					return new Response("done");
				}
				if (pathname === "/missing")
					return new Response("fixture body", {
						status: 404,
						headers: {
							"content-type": "text/plain",
							"x-tt-logid": "fixture-logid",
							"x-meego-source": "fixture-source",
						},
					});
				if (pathname === "/big")
					return new Response(largeBody, {
						headers: { "content-type": "text/plain" },
					});
				if (pathname === "/compressed")
					return new Response(Bun.gzipSync(compressedBody), {
						headers: {
							"content-type": "application/json",
							"content-encoding": "gzip",
						},
					});
				if (pathname === "/binary")
					return new Response(new Uint8Array([255, 0, 1]), {
						headers: { "content-type": "application/octet-stream" },
					});
				if (pathname === "/upload") {
					await request.arrayBuffer();
					return new Response(null, { status: 204 });
				}
				if (pathname === "/events")
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode(eventBody));
								finishers.add(() => controller.close());
							},
						}),
						{ headers: { "content-type": "text/event-stream; charset=utf-8" } },
					);
				if (pathname === "/shared") {
					sharedHits++;
					return new Response("server-shared");
				}
				if (pathname !== "/") return new Response("", { status: 204 });
				return new Response(
					'<title>Network fixture</title><p id="result"></p>' +
						'<button id="fail" onclick="console.error(&quot;logged error&quot;);fetchMissing(); throw new Error(&quot;fixture exception&quot;)">Fail</button>' +
						'<button id="pending" onclick="fetch(&quot;/delay&quot;)">Pending</button>' +
						'<button id="payloads" onclick="firePayloads()">Payloads</button>' +
						'<button id="shared" onclick="shared()">Shared</button>' +
						'<button id="cross" onclick="cross()">Cross</button>' +
						'<button id="untouched" onclick="cross(&quot;untouched&quot;)">Untouched</button>' +
						"<script>" +
						'const put = (text) => document.querySelector("#result").textContent = text;' +
						"const get = (path) => fetch(path).then(response => response.text());" +
						'const fetchMissing = () => fetch("/missing?token=secret-url#private", {method:"POST",headers:{"X-Test-Context":"fixture-context"},body:"secret-request"}).then(r=>r.text());' +
						'const firePayloads = () => Promise.all([fetchMissing(),get("/binary"),get("/big"),get("/compressed")]).then(()=>put("payloads finished"));' +
						'const shared = () => { const image = new Image(); image.src = "/shared"; document.body.append(image); get("/shared").then(put,()=>put("aborted")); };' +
						'const cross = (path="cors") => get(' +
						JSON.stringify(target.url.href) +
						' + path).then(put,()=>put("denied"));' +
						"</script>",
					{ headers: { "content-type": "text/html" } },
				);
			},
		});
	const site = startFixture();
	const other = startFixture();
	const fixtureFilters = {
		filter: "/miss(?:ing|ed)(?:\\?|$)",
		type: "fetch,xhr",
		method: "post",
		status: "400-499",
	};
	const fixtureRequests = async (...args: string[]) =>
		data(
			...args,
			"network",
			"requests",
			"--filter",
			fixtureFilters.filter,
			"--type",
			fixtureFilters.type,
			"--method",
			fixtureFilters.method,
			"--status",
			fixtureFilters.status,
		);
	const until = async <T>(
		probe: () => Promise<T>,
		ready: (result: T) => boolean,
	) => {
		const deadline = Date.now() + 6000;
		let result = await probe();
		while (!ready(result) && Date.now() < deadline) {
			await Bun.sleep(30);
			result = await probe();
		}
		assert(ready(result), JSON.stringify(result));
		return result;
	};
	const resultText = async (...prefix: string[]) =>
		(
			await data(
				...prefix,
				"eval",
				"document.querySelector('#result').textContent",
			)
		).text;
	const waitForText = (expected: string, ...prefix: string[]) =>
		until(
			() => resultText(...prefix),
			(result) => result === expected,
		);

	try {
		await run("session", "start", name, "--url", site.url.href);
		await cli("tab", "rename", "main");
		await fail("network");
		const action = await data("--observe", "click", "#fail");
		assert.match(
			JSON.stringify(action.observation.network.pageErrors),
			/fixture exception/,
		);
		const errors = await data("console", "--exceptions");
		assert.match(JSON.stringify(errors), /fixture exception/);
		const logged = await data("console", "--level", "error");
		assert.match(JSON.stringify(logged), /logged error/);
		assert.doesNotMatch(JSON.stringify(errors), /logged error/);
		await fail("console", "--exceptions", "--level", "error", "--clear");
		await fail("console", "--exceptions", "--exceptions");
		await fail("console", "--exceptions", "extra");
		assert.deepEqual(await data("console", "--exceptions"), errors);
		assert.deepEqual(await data("console", "--exceptions", "--clear"), errors);
		assert.deepEqual(await data("console", "--exceptions"), []);
		assert.deepEqual(await data("console", "--level", "error"), logged);
		const [missing] = await fixtureRequests();
		assert.equal(missing.status, 404);
		assert.equal((await fixtureRequests())[0].id, missing.id);
		assert.match(
			await fail("network", "requests", "--filter", "["),
			/valid URL regular expression/,
		);
		const detail = await data("network", "request", missing.id);
		assert.equal(detail.state, "complete");
		assert.doesNotMatch(
			JSON.stringify(detail),
			/secret-url|secret-request|private/,
		);
		const headerValues = (headers: { name: string; value: string }[]) =>
			Object.fromEntries(headers.map(({ name, value }) => [name, value]));
		assert.equal(
			headerValues(detail.requestHeaders)["x-test-context"],
			"fixture-context",
		);
		const responseHeaders = headerValues(detail.responseHeaders);
		assert.equal(responseHeaders["x-tt-logid"], "fixture-logid");
		assert.equal(responseHeaders["x-meego-source"], "fixture-source");
		assert.equal(detail.responseBody, undefined);
		const parts = [
			["request-headers", detail.requestHeaders],
			["response-headers", detail.responseHeaders],
			["request-body", "secret-request"],
			["response-body", "fixture body"],
		] as const;
		for (const [part, expected] of parts) {
			assert.deepEqual(await data("network", part, missing.id), expected);
			await fail("network", part);
			await fail("network", part, missing.id, "extra");
		}
		assert.match(
			await cli("network", "request-headers", missing.id),
			/^x-test-context: fixture-context$/m,
		);
		assert.match(
			await cli("network", "response-headers", missing.id),
			/^x-tt-logid: fixture-logid$/m,
		);
		assert.equal(
			await cli("network", "request-body", missing.id),
			"secret-request",
		);
		assert.equal(
			await cli("network", "response-body", missing.id),
			"fixture body",
		);
		const bodyPath = join(await realpath(scratch), "saved-body.txt");
		assert.deepEqual(
			await data(
				"network",
				"response-body",
				missing.id,
				"--filename",
				"saved-body.txt",
			),
			{ path: bodyPath },
		);
		assert.equal(await Bun.file(bodyPath).text(), "fixture body");
		const partsFlow = join(scratch, "network-parts.json");
		await Bun.write(
			partsFlow,
			JSON.stringify({
				steps: [
					{ command: "network requests", input: fixtureFilters },
					...parts.map(([part]) => ({
						command: `network ${part}`,
						input: { id: missing.id },
					})),
				],
			}),
		);
		assert.deepEqual(
			(await data("flow", "run", partsFlow)).steps.map(
				(step: { response: { data: unknown } }) => step.response.data,
			),
			[[missing], ...parts.map(([, expected]) => expected)],
		);
		assert.deepEqual(
			(await data("network", "request", missing.id, "--content", "text"))
				.responseBody,
			{ text: "fixture body" },
		);
		await cli("click", "#payloads");
		await waitForText("payloads finished");
		const [binary] = await data("network", "requests", "--filter", "/binary");
		const [big] = await data("network", "requests", "--filter", "/big");
		const [compressed] = await data(
			"network",
			"requests",
			"--filter",
			"/compressed",
		);
		assert.equal(
			(await data("network", "request", binary.id, "--content", "text"))
				.responseBody,
			null,
		);
		assert.deepEqual(
			(await data("network", "request", binary.id, "--content", "all"))
				.responseBody,
			{ text: "/wAB", encoding: "base64" },
		);
		const savedBinary = await data("network", "response-body", binary.id);
		assert.match(savedBinary.path, /\.bin$/);
		assert.deepEqual(
			new Uint8Array(await Bun.file(savedBinary.path).arrayBuffer()),
			new Uint8Array([255, 0, 1]),
		);
		assert.equal(await data("network", "response-body", big.id), largeBody);
		assert.equal(
			await data("network", "response-body", compressed.id),
			compressedBody,
		);
		assert.equal(await data("network", "request-body", big.id), null);
		assert.equal(
			(await data("network", "request", big.id, "--content", "all"))
				.responseBody,
			null,
		);
		await cli(
			"eval",
			`(async () => { await fetch("/upload", { method: "POST", body: "x".repeat(${largeBody.length}) }); return true; })()`,
		);
		const [upload] = await data("network", "requests", "--filter", "/upload");
		assert.equal(await data("network", "request-body", upload.id), largeBody);
		assert.equal(await data("network", "response-body", upload.id), null);

		await cli("eval", 'void fetch("/events"); true');
		const eventRequest = () =>
			data("network", "requests", "--filter", "/events");
		const [stream] = await until(
			eventRequest,
			(rows) => rows[0]?.status === 200,
		);
		assert.match(
			await fail("network", "response-body", stream.id),
			/RESPONSE_STREAM_OPEN/,
		);
		for (const finish of finishers) finish();
		finishers.clear();
		await until(eventRequest, (rows) => rows[0]?.state === "complete");
		assert.equal(await data("network", "response-body", stream.id), eventBody);

		await cli("click", "#pending");
		const listPending = async () =>
			(await data("network", "requests", "--filter", "/delay"))[0];
		const pending = await until(
			listPending,
			(request) => request?.state === "pending",
		);
		assert.equal(
			(await data("network", "request", pending.id)).state,
			"pending",
		);
		assert.deepEqual(await data("network", "response-headers", pending.id), []);
		assert.equal(await data("network", "response-body", pending.id), null);
		for (const finish of finishers) finish();
		finishers.clear();
		await until(listPending, (request) => request?.state === "complete");
		await cli("network", "requests", "--clear");
		assert.match(
			await fail("network", "request", pending.id),
			/REQUEST_EVICTED|no longer retained/,
		);
		assert.match(
			await fail("network", "request-body", missing.id),
			/REQUEST_EVICTED|no longer retained/,
		);
		assert.match(
			await fail("network", "request", "unknown-id"),
			/REQUEST_NOT_FOUND|Unknown request/,
		);
		console.log(
			"PASS: network parts return original headers, large and compressed text, binary files, and handle open streams",
		);

		await cli(
			"eval",
			"setTimeout(()=>{throw new Error('second exception')},0);true",
		);
		const second = await until(
			() => data("console", "--exceptions"),
			(rows) => rows.length > 0,
		);
		assert.match(JSON.stringify(second), /second exception/);
		await cli("console", "--clear");
		const file = join(scratch, "exceptions.json");
		await Bun.write(
			file,
			JSON.stringify({
				steps: [
					{ command: "console", input: { exceptions: true } },
					{ command: "console", input: { exceptions: true, clear: true } },
					{ command: "console", input: { exceptions: true } },
				],
			}),
		);
		await cli("tab", "new", other.url.href, "--name", "other");
		assert.deepEqual(await data("console", "--exceptions"), []);
		assert.match(
			await fail("network", "request", missing.id),
			/REQUEST_NOT_FOUND/,
		);

		await cli("--tab", "main", "tab", "switch");
		const flow = await data("flow", "run", file);
		assert.deepEqual(
			flow.steps.map(
				(step: { response: { data: unknown } }) => step.response.data,
			),
			[second, second, []],
		);
		console.log(
			"PASS 151: exceptions survive console clear and tab switches, repeated reads, Flow clear, and independent --observe",
		);
		const shared = "**/shared";
		await fail("intercept", "add", shared, "--abort", "--body", "invalid");
		await cli(
			"intercept",
			"add",
			shared,
			"--abort",
			"--resource-type",
			"xhr,fetch",
		);
		const [rule] = await data("intercept", "list");
		assert.equal(rule.abort, true);
		assert.deepEqual(rule.resourceTypes, ["xhr", "fetch"]);
		await cli("click", "#shared");
		await waitForText("aborted");
		await until(
			async () => sharedHits,
			(hits) => hits === 1,
		);
		const failed = (
			await data(
				"network",
				"requests",
				"--filter",
				"/shared",
				"--type",
				"fetch",
			)
		)[0];
		assert.equal(failed.state, "failed");
		await cli("intercept", "remove", shared);
		await cli("click", "#shared");
		await waitForText("server-shared");
		assert(sharedHits >= 2);
		// Grant only this fixture origin loopback access so Chromium reaches the
		// unmocked server and CORS decides whether its response is readable.
		await cli(
			"page-eval",
			'await page.context().grantPermissions(["local-network-access"], { origin: new URL(page.url()).origin })',
		);
		const pattern = `${target.url.href}cors`;
		await fail("intercept", "add", pattern, "--allow-origin", "*");
		await cli(
			"intercept",
			"add",
			pattern,
			"--body",
			"mock cross",
			"--allow-origin",
			site.url.origin,
		);
		await cli("click", "#cross");
		await waitForText("mock cross");
		assert.equal(networkHits, 0);
		await cli("click", "#untouched");
		await waitForText("denied");
		assert.equal(networkHits, 1);
		await cli(
			"--tab",
			"other",
			"intercept",
			"add",
			pattern,
			"--body",
			"mock cross",
			"--allow-origin",
			site.url.origin,
		);
		await cli("--tab", "other", "click", "#cross");
		await waitForText("denied", "--tab", "other");
		assert.equal(networkHits, 1);
		await cli("intercept", "clear");
		assert.deepEqual(await data("intercept", "list"), []);
		console.log(
			"PASS: abort, resource type fallback, rule removal, and exact-origin CORS on the mock only",
		);
	} finally {
		for (const finish of finishers) finish();
		await command(["session", "stop", name]);
		for (const server of [site, other, target]) server.stop(true);
	}
}
