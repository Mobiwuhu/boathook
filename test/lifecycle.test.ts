import { describe, expect, test } from "bun:test";
import { createIdleTimer } from "../packages/core/src/session/process.ts";

describe("createIdleTimer", () => {
	test("a 30-day policy does not overflow the platform timer and stop immediately", async () => {
		let stopped = false;
		const timer = createIdleTimer(30 * 86_400_000, () => {
			stopped = true;
		});
		await Bun.sleep(20);
		timer.clear();
		expect(stopped).toBe(false);
	});
	test("calls shutdown after timeout", async () => {
		let shutdownCalled = false;
		const timer = createIdleTimer(50, () => {
			shutdownCalled = true;
		});

		await Bun.sleep(100);
		expect(shutdownCalled).toBe(true);
		timer.clear();
	});

	test("reset postpones the shutdown", async () => {
		let shutdownCalled = false;
		const timer = createIdleTimer(80, () => {
			shutdownCalled = true;
		});

		await Bun.sleep(50);
		timer.reset();
		await Bun.sleep(50);
		expect(shutdownCalled).toBe(false);

		await Bun.sleep(50);
		expect(shutdownCalled).toBe(true);
		timer.clear();
	});

	test("clear prevents shutdown", async () => {
		let shutdownCalled = false;
		const timer = createIdleTimer(50, () => {
			shutdownCalled = true;
		});

		timer.clear();
		await Bun.sleep(100);
		expect(shutdownCalled).toBe(false);
	});
});
