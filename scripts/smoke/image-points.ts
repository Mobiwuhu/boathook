import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import { desktop } from "../../packages/core/src/browser/display.ts";
import { BrowserEnvironment } from "../../packages/core/src/browser/environment.ts";

// The screenshot consumer lives in the browser runtime. Exercise it against
// an independent CDP client before any input reaches Chrome.
export async function checkImagePoints(scratch: string) {
	const browser = await chromium.launch({
		channel: "chrome",
		executablePath:
			process.env.BOATHOOK_SMOKE_CHROME ??
			process.env.BOATHOOK_CHROME_EXECUTABLE,
	});
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		const env = new BrowserEnvironment();
		const client = await page.context().newCDPSession(page);
		await env.attach(page, client);
		const selected = env.forPage(page);
		const external = await page.context().newCDPSession(page);
		await page.setContent(`<!doctype html><style>body{margin:0;height:1800px}button{position:absolute;top:380px;right:40px;width:120px;height:50px}</style>
 <button onclick="document.title=String(+document.title+1)">hit</button><title>0</title>`);
		await selected.setDisplay(desktop({ width: 1920, height: 1080 }));
		const path = join(scratch, "points.png");
		await page.evaluate(() => window.scrollTo(0, 300));
		const old = await selected.capture({ path, viewport: true });
		const click = async (id: string, x: number, y: number) => {
			const point = await selected.imagePoint(id, { x, y });
			await page.mouse.click(point.x, point.y);
		};
		assert.deepEqual(
			await selected.imagePoint(old.screenshotId, { x: 1820, y: 105 }),
			{ x: 1820, y: 105 },
		);
		await external.send("Emulation.setDeviceMetricsOverride", {
			width: 1440,
			height: 900,
			deviceScaleFactor: 2,
			mobile: false,
		});
		const change = await selected.inspect();
		assert.equal(change.actual.width, 1440);
		assert.equal(change.applied.width, 1920);
		assert(change.differences.includes("width"));
		await assert.rejects(click(old.screenshotId, 1820, 105), {
			code: "STALE_SCREENSHOT",
		});
		assert.equal(await page.title(), "0");
		const crop = await selected.capture({
			path,
			viewport: false,
			locator: page.locator("button"),
		});
		assert.deepEqual(await selected.inspect(), change);
		assert.deepEqual(crop.pixels, { width: 240, height: 100 });
		assert.deepEqual(crop.css, { x: 1280, y: 380, width: 120, height: 50 });
		await click(crop.screenshotId, 120, 50);
		assert.equal(await page.title(), "1");
		await page.evaluate(() => {
			const button = document.querySelector("button");
			if (button) button.style.right = "140px";
		});
		await assert.rejects(click(crop.screenshotId, 120, 50), {
			code: "STALE_SCREENSHOT",
		});
		assert.equal(await page.title(), "1");
		const original = await selected.capture({
			path,
			viewport: false,
			locator: page.locator("button"),
		});
		await page
			.locator("button")
			.evaluate((button) => button.replaceWith(button.cloneNode(true)));
		await assert.rejects(click(original.screenshotId, 120, 50), {
			code: "STALE_SCREENSHOT",
		});
		assert.equal(await page.title(), "1");
		const all = await selected.capture({ path, viewport: false });
		await assert.rejects(click(crop.screenshotId, 120, 50), {
			code: "STALE_SCREENSHOT",
		});
		await assert.rejects(click(all.screenshotId, 20, 0), {
			code: "OUTSIDE_VIEWPORT",
		});
		await assert.rejects(click(all.screenshotId, all.pixels.width, 800), {
			code: "OUTSIDE_VIEWPORT",
		});
		assert.deepEqual(
			await selected.imagePoint(all.screenshotId, { x: 2680, y: 810 }),
			{ x: 1340, y: 105 },
		);
		await page.evaluate(() => window.scrollTo(0, 250));
		await assert.rejects(click(all.screenshotId, 2680, 810), {
			code: "STALE_SCREENSHOT",
		});
		const current = await selected.capture({ path, viewport: true });
		const other = await page.context().newPage();
		await env.attach(other, await page.context().newCDPSession(other));
		await assert.rejects(
			env.forPage(other).imagePoint(current.screenshotId, { x: 10, y: 10 }),
			{ code: "STALE_SCREENSHOT" },
		);
		await other.close();
		env.release(other);
		assert.throws(() => env.forPage(other), { code: "TAB_GONE" });
		await page.evaluate(() => window.scrollTo(0, 0));
		const before = await selected.capture({ path, viewport: true });
		await page.goto("about:blank");
		await page.setContent("<style>body{margin:0;height:1800px}</style>");
		await assert.rejects(click(before.screenshotId, 10, 10), {
			code: "STALE_SCREENSHOT",
		});
		await external.detach();
		console.log(
			"PASS: 1920 to 1440 external resize blocks stale (1820,105), no click, fresh DPR 2 crop hits once, cross-tab, scroll, document and bounds checks",
		);
	} finally {
		await browser.close();
	}
}
