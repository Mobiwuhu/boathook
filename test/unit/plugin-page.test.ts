import { expect, mock, test } from "bun:test";
import type { Page } from "playwright";
import { bindPage } from "../../packages/core/src/plugins/page.ts";

test("the plugin page adapts isolation and exposes only managed handle operations", async () => {
	const dispose = mock(async () => {});
	const raw = {
		dispose,
		asElement: () => ({ dispose, boundingBox: async () => null, click() {} }),
	};
	const evaluate = mock(async () => 7);
	const evaluateHandle = mock(async () => raw);
	const page = bindPage({ evaluate, evaluateHandle } as unknown as Page);
	const read = (n: number) => n + 1;
	expect(await page.evaluate(read, 6, false)).toBe(7);
	expect(evaluate).toHaveBeenCalledWith(read, 6, { isolatedContext: false });
	const find = () => document.body;
	const handle = await page.evaluateHandle(find);
	expect(evaluateHandle).toHaveBeenCalledWith(find, undefined, {
		isolatedContext: true,
	});
	expect(Object.keys(handle.asElement() ?? {}).sort()).toEqual([
		"boundingBox",
		"dispose",
	]);
	await handle.dispose();
	expect(dispose).toHaveBeenCalledTimes(1);
	expect(Object.isFrozen(page)).toBe(true);
});
