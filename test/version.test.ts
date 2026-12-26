import { describe, expect, test } from "bun:test";
import { parseArgs } from "../apps/cli/src/cli/parse.ts";
import { formatVersion } from "../apps/cli/src/cli/version.ts";

describe("formatVersion", () => {
	test("reports the package version and the current runtime platform", async () => {
		const pkg = await import("../apps/cli/package.json");
		const output = formatVersion();
		expect(output).toBe(
			`boathook ${pkg.default.version} (${process.platform}-${process.arch})`,
		);
	});
});

describe("version in CLI", () => {
	test("parseArgs handles 'version' command", () => {
		const result = parseArgs(["version"]);
		expect(result).toEqual({
			cmd: "version",
			args: [],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});

	test("parseArgs handles '--version' flag", () => {
		const result = parseArgs(["--version"]);
		expect(result).toEqual({
			cmd: "--version",
			args: [],
			timeout: undefined,
			session: undefined,
			json: false,
		});
	});
});
