import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "playwright";
import { BrowserEnvironment } from "../packages/core/src/browser/environment.ts";

test("failed media application restores the selected tab and preserves new-tab defaults", async () => {
	let actual = { colorScheme: "light", reducedMotion: "no-preference" };
	const page = {
		isClosed: () => false,
		evaluate: async () => actual,
	} as unknown as Page;
	const environment = new BrowserEnvironment(undefined, {
		colorScheme: "light",
	});
	const client = Object.assign(new EventEmitter(), {
		async send(
			_method: string,
			{ features }: { features: { name: string; value: string }[] },
		) {
			actual = {
				colorScheme:
					features.find(({ name }) => name === "prefers-color-scheme")?.value ??
					"no-preference",
				reducedMotion: "no-preference",
			};
			if (actual.colorScheme === "dark")
				throw new Error("media write failed after applying");
		},
	}) as unknown as CDPSession;
	await environment.attach(page, client);
	const settings = environment.forPage(page);
	await expect(settings.setMedia({ colorScheme: "dark" })).rejects.toThrow(
		"media write failed",
	);
	expect(await settings.inspectMedia()).toEqual({
		applied: { colorScheme: "light" },
		defaults: { colorScheme: "light" },
		actual: { colorScheme: "light", reducedMotion: "no-preference" },
	});
});
