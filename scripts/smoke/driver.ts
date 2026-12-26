import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { chromium, type WebSocketRoute } from "playwright";
import ts from "typescript";
import { createsHandle } from "../../packages/core/src/browser/operations.ts";
import { callKind } from "../../packages/core/src/browser/playwright-proxies.ts";
import { withTimeout } from "../../packages/core/src/runtime/timeout.ts";

// Check known driver hooks without reserving unrelated fields like a site's _id.
async function checkPrivateAccess() {
	const root = join(import.meta.dir, "../..");
	const files = new Bun.Glob("{apps,packages}/*/src/**/*.ts");
	for (const file of files.scanSync({ cwd: root })) {
		const source = await Bun.file(join(root, file)).text();
		if (
			/(?:playwright|patchright)-core\/lib\/|\b_(?:connection|dispatcherByGuid)\b/.test(
				source,
			)
		)
			assert.equal(file, "packages/core/src/browser/patchright.ts", file);
		if (
			/\b__pwWebSocket|\b_(?:channel|preLaunchedBrowser|webSocketRoutes|updateWebSocketInterceptionPatterns|apiEnsureOpened)\b/.test(
				source,
			)
		)
			assert.match(
				file,
				/^packages\/core\/src\/browser\/(patchright|script-channel|socket-page|websocket-route)\.ts$/,
			);
	}
}

// Compare real client objects to the installed declarations, independently of
// how Patchright emits decorators or implements an ordinary promise wrapper.
async function checkMethods(objects: Record<string, object | undefined>) {
	const core = join(import.meta.dir, "../../packages/core");
	const pkg = Bun.resolveSync("playwright-core/package.json", core);
	const path = join(dirname(pkg), "types/types.d.ts");
	const source = ts.createSourceFile(
		path,
		await Bun.file(path).text(),
		ts.ScriptTarget.Latest,
	);
	const remaining = new Set(Object.keys(objects));
	let signatures = 0;
	for (const entry of source.statements) {
		if (!ts.isInterfaceDeclaration(entry) || !remaining.delete(entry.name.text))
			continue;
		const target = objects[entry.name.text];
		assert(target, entry.name.text);
		for (const member of entry.members) {
			if (
				!ts.isMethodSignature(member) ||
				!member.type ||
				!ts.isIdentifier(member.name)
			)
				continue;
			const name = member.name.text;
			const key: string = `${entry.name.text}.${name}`;
			const fn: unknown = Reflect.get(target, name);
			assert(typeof fn === "function", key);
			const kind = callKind(
				target,
				name,
				fn as (...args: unknown[]) => unknown,
			);
			const result = member.type.getText(source);
			const promise = result.startsWith("Promise<");
			assert.equal(
				kind === "clearListeners"
					? member.parameters.length === 2
					: kind === "promise",
				promise,
				key,
			);
			// Only newly returned handles transfer here. asElement() aliases the original.
			assert.equal(
				createsHandle(target, name),
				promise &&
					/\b(?:SmartHandle|JSHandle|ElementHandle(?:ForTag)?)\b/.test(result),
				key,
			);
			signatures++;
		}
	}
	assert.deepEqual([...remaining], []);
	console.log(
		"Driver contract:",
		Object.keys(objects).length,
		"receivers,",
		signatures,
		"signatures",
	);
}

export async function checkDriver(
	executablePath: string | undefined,
	url: string,
) {
	await checkPrivateAccess();
	const browser = await chromium.launch({ executablePath });
	try {
		const page = await browser.newPage();
		const context = page.context();
		const objects: Record<string, object | undefined> = {
			Page: page,
			Frame: page.mainFrame(),
			Browser: browser,
			BrowserType: chromium,
			BrowserContext: context,
			CDPSession: await context.newCDPSession(page),
			Mouse: page.mouse,
			Keyboard: page.keyboard,
			Touchscreen: page.touchscreen,
			FrameLocator: page.frameLocator("iframe"),
			Locator: page.locator("button"),
			Tracing: context.tracing,
			Clock: context.clock,
			APIRequestContext: context.request,
			APIResponse: await context.request.get(url),
			Coverage: page.coverage,
			Screencast: page.screencast,
			WebStorage: page.localStorage,
			Credentials: context.credentials,
			Debugger: context.debugger,
			Dialog: undefined,
			Route: undefined,
		};
		await page.route(url, (route) => {
			objects.Route = route;
			return route.continue();
		});
		const response = await page.goto(url);
		assert(response);
		objects.Response = response;
		objects.Request = response.request();
		objects.ElementHandle = await page.locator("button").elementHandle();
		objects.JSHandle = await page.evaluateHandle(() => ({}));
		// Patchright disables Runtime.consoleAPICalled. Use a browser network error.
		await page.route("**/missing", (route) => route.fulfill({ status: 404 }));
		[objects.ConsoleMessage] = await Promise.all([
			page.waitForEvent("console", { timeout: 5000 }),
			page.evaluate(async () => {
				await fetch("/missing");
			}),
		]);
		page.once("dialog", (dialog) => {
			objects.Dialog = dialog;
			return dialog.dismiss();
		});
		const mock = Promise.withResolvers<WebSocketRoute>();
		await page.routeWebSocket("**/mock", (socket) => mock.resolve(socket));
		[objects.Worker, objects.WebSocket, objects.WebSocketRoute] =
			await Promise.all([
				page.waitForEvent("worker", { timeout: 5000 }),
				page.waitForEvent("websocket", { timeout: 5000 }),
				withTimeout(() => mock.promise, 5000),
				page.evaluate(
					() => {
						alert("driver");
						new Worker(
							URL.createObjectURL(new Blob([""], { type: "text/javascript" })),
						);
						new WebSocket("/socket");
						new WebSocket("/mock");
					},
					undefined,
					{ isolatedContext: false },
				),
			]);
		await checkMethods(objects);
	} finally {
		await browser.close();
	}
}
