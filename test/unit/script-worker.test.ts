import { expect, mock, test } from "bun:test";
import { runScript } from "../../packages/core/src/commands/script.ts";

test("cancellation during setup revokes the worker and waits for channel cleanup", async () => {
	const controller = new AbortController();
	const dispatch = mock(async () => {});
	let disposed = false;
	const dispose = mock(async () => {
		await new Promise<void>((resolve) => setImmediate(resolve));
		disposed = true;
	});
	const result = await runScript(
		{ code: "42", args: [], input: undefined },
		() => {
			controller.abort(new Error("cancelled during setup"));
			return { guid: "page", dispatch, dispose };
		},
		controller.signal,
		"tab",
	);
	expect(result).toEqual({ ok: false, error: "cancelled during setup" });
	expect(dispatch).not.toHaveBeenCalled();
	expect(dispose).toHaveBeenCalledTimes(1);
	expect(disposed).toBe(true);
});
