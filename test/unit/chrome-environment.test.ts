import { expect, test } from "bun:test";
import { chromeEnvironment } from "../../packages/core/src/runtime/executables.ts";

for (const [platform, key, limit] of [
	["linux", "TMPDIR", 62],
	["darwin", "MAC_CHROMIUM_TMPDIR", 200],
] as const) {
	test(`${platform} preserves temporary directories that fit Chrome's socket`, () => {
		const root = `/${"x".repeat(limit - 4)}录`;
		const fits = Object.freeze({ [key]: `${root}/` });
		expect(chromeEnvironment(fits, platform) ?? fits).toEqual(fits);

		const over = Object.freeze({ [key]: `${root}x`, HOME: "/home/test" });
		expect(chromeEnvironment(over, platform)).toEqual({
			[key]: "/tmp",
			HOME: "/home/test",
		});
	});
}

test("Chrome on macOS ignores a long generic TMPDIR", () => {
	const env = Object.freeze({ TMPDIR: "/".padEnd(256, "x") });
	expect(chromeEnvironment(env, "darwin") ?? env).toEqual(env);
});
