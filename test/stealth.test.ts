import { describe, expect, mock, test } from "bun:test";
import {
	applyStealthScripts,
	getHighEntropyDefaults,
	stealthArgs,
} from "../packages/core/src/browser/stealth.ts";

describe("stealthArgs", () => {
	test("returns an array of launch args", () => {
		const args = stealthArgs();
		expect(Array.isArray(args)).toBe(true);
	});

	test("includes --disable-blink-features=AutomationControlled", () => {
		const args = stealthArgs();
		expect(args).toContain("--disable-blink-features=AutomationControlled");
	});

	test("launch arguments leave extension loading to the browser layer", () => {
		const args = stealthArgs();
		expect(args.some((arg) => arg.startsWith("--load-extension="))).toBe(false);
		expect(
			args.some((arg) => arg.startsWith("--disable-extensions-except=")),
		).toBe(false);
	});

	test("includes --user-agent flag when UA is provided", () => {
		const ua =
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/146.0.0.0 Safari/537.36";
		const args = stealthArgs(ua);
		expect(args).toContain(`--user-agent=${ua}`);
	});

	test("omits --user-agent flag when no UA is provided", () => {
		const args = stealthArgs();
		const uaArg = args.find((a) => a.startsWith("--user-agent="));
		expect(uaArg).toBeUndefined();
	});
});

describe("getHighEntropyDefaults", () => {
	test("returns non-zero platformVersion", () => {
		const defaults = getHighEntropyDefaults();
		expect(defaults.platformVersion).not.toBe("0.0.0");
	});

	test("returns valid architecture", () => {
		const defaults = getHighEntropyDefaults();
		expect(["arm", "x86"]).toContain(defaults.architecture);
	});

	test("returns 64-bit bitness", () => {
		const defaults = getHighEntropyDefaults();
		expect(defaults.bitness).toBe("64");
	});
});

describe("applyStealthScripts", () => {
	async function initSource() {
		const addInitScript = mock(async (_script: () => void) => {});
		await applyStealthScripts({ addInitScript } as never, "146.0.7680.165");
		expect(addInitScript.mock.calls[0][1]).toBe("146.0.7680.165");
		expect(addInitScript).toHaveBeenCalledTimes(1);
		return addInitScript.mock.calls[0][0].toString();
	}
	test("does not pin device or screen values in the document", async () => {
		const source = await initSource();
		for (const field of [
			"NavigatorUAData",
			"Screen.prototype",
			"Navigator.prototype",
			"userAgent",
			"webdriver",
		])
			expect(source).not.toContain(field);
	});
	test("leaves native getters and Function.toString alone", async () => {
		const source = await initSource();
		for (const patch of [
			"getter.toString =",
			"f.toString =",
			"Function.prototype.toString =",
		])
			expect(source).not.toContain(patch);
	});
	test("retains runtime and connection initialization", async () => {
		const source = await initSource();
		for (const field of [
			"runtime",
			"sendMessage",
			"Receiving end does not exist",
			"downlinkMax",
		])
			expect(source).toContain(field);
	});
});
