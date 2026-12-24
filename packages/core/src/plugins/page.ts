import type { PluginPage } from "@boathook/plugin-sdk";
import type { Page } from "playwright";

export function bindPage(page: Page): PluginPage {
	return Object.freeze<PluginPage>({
		url: () => page.url(),
		title: () => page.title(),
		evaluate<Result, Arg>(
			fn: Parameters<typeof page.evaluate<Result, Arg>>[0],
			arg: Arg,
			isolatedContext = true,
		) {
			return page.evaluate<Result, Arg>(fn, arg, { isolatedContext });
		},
		async evaluateHandle<Result, Arg>(
			fn: Parameters<typeof page.evaluateHandle<Result, Arg>>[0],
			arg: Arg,
			isolatedContext = true,
		) {
			const handle = await page.evaluateHandle<Result, Arg>(fn, arg, {
				isolatedContext,
			});
			return Object.freeze({
				dispose: () => handle.dispose(),
				asElement() {
					const element = handle.asElement();
					return (
						element &&
						Object.freeze({
							boundingBox: () => element.boundingBox(),
							dispose: () => element.dispose(),
						})
					);
				},
			});
		},
		screenshot: (options) => page.screenshot({ ...options, mask: undefined }),
		mouse: Object.freeze<PluginPage["mouse"]>({
			click: (...args) => page.mouse.click(...args),
			dblclick: (...args) => page.mouse.dblclick(...args),
			down: (...args) => page.mouse.down(...args),
			move: (...args) => page.mouse.move(...args),
			up: (...args) => page.mouse.up(...args),
			wheel: (...args) => page.mouse.wheel(...args),
		}),
		keyboard: Object.freeze<PluginPage["keyboard"]>({
			down: (...args) => page.keyboard.down(...args),
			insertText: (...args) => page.keyboard.insertText(...args),
			press: (...args) => page.keyboard.press(...args),
			type: (...args) => page.keyboard.type(...args),
			up: (...args) => page.keyboard.up(...args),
		}),
	});
}
