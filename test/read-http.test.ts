import { expect, test } from "bun:test";
import { pageCommands } from "../packages/core/src/commands/definitions/page.ts";
import { readHttpDocument } from "../packages/core/src/commands/read-http.ts";

const local = (fetch: (request: Request) => Response) =>
	Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });

test("URL reads stay out of browser flows and rendered reads remain valid", () => {
	const { read } = pageCommands;
	expect(read.prepare("read", ["--outline"]).ok).toBe(true);
	expect(read.prepare("read", ["--raw"])).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
		error: expect.stringContaining("require a URL"),
	});
	expect(read.prepare("read", ["http://127.0.0.1:1/"])).toMatchObject({
		ok: false,
		code: "INVALID_ARGUMENTS",
		error: expect.stringContaining("Use the CLI"),
	});
});

test("Markdown fallback preserves the origin even with a double slash path", async () => {
	const requested: string[] = [];
	const server = local((request) => {
		const { pathname, search } = new URL(request.url);
		requested.push(pathname + search);
		return pathname.endsWith(".md")
			? new Response("# Guide", {
					headers: { "content-type": "text/markdown" },
				})
			: new Response("HTML", { headers: { "content-type": "text/html" } });
	});
	try {
		const url = `${server.url.origin}//fixture/guide?format=md`;
		const document = await readHttpDocument({
			url,
			raw: true,
			requireMd: true,
		});
		expect(document.content).toBe("# Guide");
		expect(requested).toEqual([
			"//fixture/guide?format=md",
			"//fixture/guide.md?format=md",
		]);
	} finally {
		await server.stop(true);
	}
});

test("an index redirect cannot leave the supplied origin", async () => {
	let requests = 0;
	const alternate = local(() => {
		requests++;
		return new Response("Alternate origin");
	});
	const server = local(() => Response.redirect(alternate.url));
	try {
		await expect(
			readHttpDocument({ url: server.url.href, llms: "full" }),
		).rejects.toMatchObject({
			code: "READ_REDIRECT_ORIGIN",
		});
		expect(requests).toBe(0);
	} finally {
		await server.stop(true);
		await alternate.stop(true);
	}
});
