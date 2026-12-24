import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, CDPSession, Worker } from "playwright";
import manifest from "../packages/core/src/browser/network-extension/manifest.json";
import { loadNetworkExtension } from "../packages/core/src/browser/network-rules.ts";

const directory = join(
	import.meta.dir,
	"../packages/core/src/browser/network-extension",
);
const extension = {
	id: "managed",
	name: manifest.name,
	version: manifest.version,
	path: realpathSync(directory),
	enabled: true,
};

function fixture(installed: (typeof extension)[]) {
	const calls: string[] = [];
	function worker(name: string) {
		return {
			url: () => "chrome-extension://managed/worker.js",
			async evaluate(_fn: unknown, _data: unknown): Promise<unknown> {
				calls.push(name);
				return null;
			},
		} as Worker;
	}
	const workers = [worker("existing")];
	const cdp = {
		async send(method: string) {
			calls.push(method);
			if (method === "Extensions.getExtensions")
				return { extensions: installed };
			if (method === "Extensions.loadUnpacked") {
				workers.push(worker("new"));
				return { id: extension.id };
			}
			throw Error(method);
		},
		async detach() {
			calls.push("detach");
		},
	} as CDPSession;
	const browser = { newBrowserCDPSession: async () => cdp } as Browser;
	const context = {
		browser: () => browser,
		serviceWorkers: () => workers,
	} as BrowserContext;
	return { context, calls };
}

async function updateRules(installed: (typeof extension)[]) {
	const { context, calls } = fixture(installed);
	const store = await loadNetworkExtension(context, directory);
	await store.forPlugin("test").replace([
		{
			action: { type: "block" },
			condition: { urlFilter: "invalid.example" },
		},
	]);
	return calls;
}

describe("network extension startup", () => {
	test("a reopened profile keeps its running extension worker", async () => {
		expect(await updateRules([extension])).toEqual([
			"Extensions.getExtensions",
			"detach",
			"existing",
		]);
	});

	test.each(
		[
			[],
			[{ ...extension, path: `${directory}-other` }],
			[{ ...extension, name: "another extension" }],
			[{ ...extension, enabled: false }],
			[{ ...extension, version: "0.0.1" }],
		].map((installed) => ({ installed })),
	)("loads the managed extension when unavailable (%#)", async ({
		installed,
	}) => {
		expect(await updateRules(installed)).toEqual([
			"Extensions.getExtensions",
			"Extensions.loadUnpacked",
			"detach",
			"new",
		]);
	});
});
