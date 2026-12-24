import { expect, mock, test } from "bun:test";
import { runScript } from "../../packages/core/src/commands/script.ts";

test("cancellation while opening the driver channel revokes the worker", async () => {
	const controller = new AbortController();
	const dispatch = mock(async () => {});
	const dispose = mock(() => {});
	const result = await runScript(
		{ expression: ["42"] },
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
});
