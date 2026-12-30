import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { withLanguage } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import type { Page } from "playwright";
import { InputHolds } from "../packages/core/src/browser/input-holds.ts";
import { pageCommands } from "../packages/core/src/commands/definitions/page.ts";
import { prepareCli } from "./support/commands.ts";

const signal = () => new AbortController().signal;
const key = { kind: "keyboard", value: "Shift" } as const;

function fixture() {
	const errors = mock((_error: unknown) => {});
	const holds = new InputHolds(errors, (run) => run());
	const down = mock(async (_key: string) => {});
	const up = mock(async (_key: string) => {});
	const close = mock(async () => {
		throw new Error("close failed");
	});
	const page = Object.assign(new EventEmitter(), {
		keyboard: { down, up },
		mouse: { down, up },
		isClosed: () => false,
		close,
	}) as unknown as Page;
	return { holds, page, down, up, close, errors };
}

test("a missing or stale ID reports the current hold without disclosing its owner", async () => {
	const { holds, page, up } = fixture();
	const { inputHold, expiresAt } = await holds.run(
		page,
		undefined,
		signal(),
		(current) =>
			holds
				.forPage(page, page, "tab", current)
				.down({ kind: "mouse", value: "left" }, 30_000),
	);
	try {
		for (const owner of [undefined, crypto.randomUUID()]) {
			const error = await withLanguage("zh-CN", () =>
				holds
					.run(page, owner, signal(), async () => {
						throw new Error("unexpected dispatch");
					})
					.catch((e) => e),
			);
			expect(error).toMatchObject({ code: "INPUT_HELD", exitCode: 2 });
			expect(error.details).toEqual({
				tabId: "tab",
				kind: "mouse",
				button: "left",
				expiresAt,
				remainingMs: expect.any(Number),
			});
			expect(error.details.remainingMs).toBeGreaterThan(0);
			expect(error.details.remainingMs).toBeLessThanOrEqual(30_000);
			expect(error.message).toContain(String(error.details.remainingMs));
			expect(error.message).toMatch(/鼠标.*--input-hold.*检查页面/);
			expect(error.message).not.toContain(inputHold);
		}
		expect(up).not.toHaveBeenCalled();
		expect(holds.owns(page, inputHold)).toBe(true);
	} finally {
		await holds.release();
	}
});

test("session conflicts describe each tab and omit held key values", async () => {
	const { holds, page } = fixture();
	const other = fixture().page;
	const press = (target: Page, tab: string, owner?: string) =>
		holds.run(target, owner, signal(), (current) =>
			holds
				.forPage(target, target, tab, current)
				.down(owner ? { kind: "mouse", value: "right" } : key),
		);
	try {
		const { inputHold } = await press(page, "a");
		await press(page, "a", inputHold);
		await press(other, "b");
		expect(() => holds.assertIdle(() => true)).not.toThrow();
		await expect(
			Promise.try(() => holds.assertIdle((id) => id === "a")),
		).rejects.toMatchObject({ code: "INPUT_HELD" });
		const error = await Promise.try(() => holds.assertIdle()).catch((e) => e);
		expect(error).toMatchObject({
			code: "INPUT_HELD",
			details: {
				holds: [
					{
						tabId: "a",
						kind: "both",
						button: "right",
						remainingMs: expect.any(Number),
					},
					{ tabId: "b", kind: "keyboard", remainingMs: expect.any(Number) },
				],
			},
		});
		expect(JSON.stringify([error.message, error.details])).not.toContain(
			inputHold,
		);
		expect(JSON.stringify([error.message, error.details])).not.toContain(
			"Shift",
		);
	} finally {
		await holds.release();
	}
});

test("revocation waits for interrupted dispatch before physically releasing input", async () => {
	const { holds, page, up } = fixture();
	const started = Promise.withResolvers<void>();
	const settle = Promise.withResolvers<void>();
	const outer = new AbortController();
	const work = holds.run(page, undefined, outer.signal, async (current) => {
		await holds.forPage(page, page, "tab", current).down(key);
		started.resolve();
		await settle.promise;
	});
	await started.promise;
	outer.abort(new Error("cancelled"));
	await Promise.resolve();
	expect(up).not.toHaveBeenCalled();
	settle.resolve();
	await expect(work).rejects.toThrow("cancelled");
	expect(up.mock.calls).toEqual([["Shift"]]);
	await expect(
		holds.run(page, undefined, signal(), async () => 1),
	).resolves.toBe(1);
});

test("expiry during dispatch warns about retries and releases the input once", async () => {
	const { holds, page, down, up } = fixture();
	const work = holds.run(page, undefined, signal(), (current) => {
		down.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					current.addEventListener("abort", () => resolve(), { once: true });
				}),
		);
		return holds.forPage(page, page, "tab", current).down(key, 10);
	});
	await expect(work).rejects.toMatchObject({
		code: "INPUT_HOLD_EXPIRED",
		message: expect.stringMatching(
			/may already have taken effect.*Check the result.*retry/,
		),
	});
	expect(up.mock.calls).toEqual([["Shift"]]);
	holds.assertIdle();
});

test("a rejected release preserves the previous owner's hold without sending input", async () => {
	const { holds, page, up } = fixture();
	const { inputHold } = await holds.run(page, undefined, signal(), (current) =>
		holds.forPage(page, page, "tab", current).down(key),
	);
	const release = (value: string) =>
		holds.run(page, inputHold, signal(), (current) =>
			holds.forPage(page, page, "tab", current).up({ kind: "keyboard", value }),
		);
	try {
		await expect(release("Alt")).rejects.toMatchObject({
			code: "INPUT_HOLD_NOT_FOUND",
		});
		expect(up).not.toHaveBeenCalled();
		expect(holds.owns(page, undefined)).toBe(false);
		await release("Shift");
		expect(up.mock.calls).toEqual([["Shift"]]);
	} finally {
		await holds.release();
	}
});

test("failed dispatch tries to release input before admitting another caller", async () => {
	const { holds, page, down, up } = fixture();
	down.mockImplementationOnce(async () => {
		throw new Error("failed after dispatch");
	});
	const work = holds.run(page, undefined, signal(), (current) =>
		holds.forPage(page, page, "tab", current).down(key),
	);
	await expect(work).rejects.toThrow("failed after dispatch");
	expect(up.mock.calls).toEqual([["Shift"]]);
	await expect(
		holds.run(page, undefined, signal(), async () => 1),
	).resolves.toBe(1);
});

test("failed cleanup fences the input without closing the tab", async () => {
	const { holds, page, up, close, errors } = fixture();
	const { inputHold } = await holds.run(page, undefined, signal(), (current) =>
		holds.forPage(page, page, "tab", current).down(key),
	);
	up.mockImplementationOnce(async () => {
		throw new Error("driver cannot release input");
	});
	await holds.close(page);
	expect(close).not.toHaveBeenCalled();
	expect(errors).toHaveBeenCalledTimes(1);
	expect(() => holds.assertAvailable(page, inputHold)).toThrow(
		"has not confirmed release",
	);
	await expect(Promise.try(() => holds.assertIdle())).rejects.toMatchObject({
		code: "INPUT_HELD",
		details: { holds: [{ tabId: "tab", remainingMs: null }] },
	});
	const work = mock(async () => {});
	await expect(holds.run(page, undefined, signal(), work)).rejects.toThrow(
		"could not be released",
	);
	await expect(holds.run(page, inputHold, signal(), work)).rejects.toThrow(
		"could not be released",
	);
	expect(work).not.toHaveBeenCalled();
	const other = fixture().page;
	await expect(
		holds.run(other, undefined, signal(), async () => "ready"),
	).resolves.toBe("ready");
	expect(() => holds.assertIdle()).toThrow();
	holds.closed(page);
	holds.assertIdle();
});

test("press declares the modifiers it would release from its validated keys", async () => {
	const { holds, page } = fixture();
	await holds.run(page, undefined, signal(), (current) =>
		holds.forPage(page, page, "tab", current).down({
			kind: "keyboard",
			value: "ShiftLeft",
		}),
	);

	try {
		const compatible = prepareCli(pageCommands.press, "press", [
			"ArrowDown",
			"+",
		]);
		const conflict = prepareCli(pageCommands.press, "press", [
			"Tab",
			"ShiftRight++",
		]);
		expect(compatible.ok).toBe(true);
		expect(conflict.ok).toBe(true);
		if (!compatible.ok || !conflict.ok) return;
		expect(() =>
			holds.assertCompatible(page, compatible.behavior?.inputUse),
		).not.toThrow();
		expect(() =>
			holds.assertCompatible(page, conflict.behavior?.inputUse),
		).toThrow("This action can release held input");
	} finally {
		await holds.release();
	}
});

test("unrecoverable temporary input releases an earlier hold owned by the same caller", async () => {
	const { holds, page, up } = fixture();
	try {
		const { inputHold: owner } = await holds.run(
			page,
			undefined,
			signal(),
			(current) => holds.forPage(page, page, "tab", current).down(key),
		);
		await expect(
			holds.run(page, owner, signal(), async () => {
				throw new CommandError(
					"INPUT_CLEANUP_FAILED",
					"touch cancellation failed",
				);
			}),
		).rejects.toThrow("touch cancellation failed");
		expect(up.mock.calls).toEqual([["Shift"]]);
		expect(() => holds.assertIdle()).not.toThrow();
	} finally {
		await holds.release();
	}
});
