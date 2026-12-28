import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	inspectProcess,
	linuxProcessArguments,
} from "../../packages/core/src/runtime/process-identity.ts";

test.skipIf(process.platform !== "linux")(
	"procfs reads distinguish a vanished process from an access failure",
	() => {
		const original = fs.readFileSync;
		const read = spyOn(fs, "readFileSync");
		function failNextRead(code: string) {
			read.mockImplementationOnce(() => {
				throw Object.assign(new Error(code), { code });
			});
		}
		try {
			failNextRead("ESRCH");
			expect(inspectProcess(process.pid)).toBeUndefined();

			// The process can also exit after stat but before reading cmdline.
			read.mockImplementationOnce(original);
			failNextRead("ESRCH");
			expect(inspectProcess(process.pid)).toBeUndefined();

			failNextRead("EACCES");
			expect(() => inspectProcess(process.pid)).toThrow("EACCES");
		} finally {
			read.mockRestore();
		}
	},
);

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
