import { expect, test } from "bun:test";
import { linuxProcessArguments } from "../../packages/core/src/runtime/process-identity.ts";

test("Chrome's rewritten process title preserves whole flags and paths with spaces", () => {
	const marker = "--boathook-instance=abcde";
	const profile = "--user-data-dir=/tmp/my profile";
	for (const separator of ["\0", " "]) {
		const args = linuxProcessArguments(
			`${["/usr/bin/chrome", marker, profile, "--remote-debugging-pipe"].join(
				separator,
			)}\0\0`,
		);
		expect(args).toContain(marker);
		expect(args).toContain(profile);
		expect(args).not.toContain("--boathook-instance=abc");
		expect(args).not.toContain("--user-data-dir=/tmp/my");
	}
});

test("ordinary argv never promotes an embedded string to a flag", () => {
	const args = linuxProcessArguments(
		"tool\0--example=title --boathook-instance=abcde\0",
	);
	expect(args).not.toContain("--boathook-instance=abcde");
});
