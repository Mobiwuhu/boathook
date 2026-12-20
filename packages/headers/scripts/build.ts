import { join } from "node:path";
import { withLanguage } from "@boathook/i18n";
import {
	describePlugin,
	pluginManifestFile,
} from "@boathook/plugin-sdk/manifest";

const build = Bun.spawn(
	[
		process.execPath,
		"build",
		"src/index.ts",
		"--target=bun",
		"--outdir=dist",
		...process.argv.slice(2),
	],
	{ stdout: "inherit", stderr: "inherit" },
);
const exitCode = await build.exited;
if (exitCode !== 0) process.exit(exitCode);

const { default: plugin } = await import(
	join(import.meta.dir, "../dist/index.js")
);
await Bun.write(
	pluginManifestFile,
	withLanguage("en", () => JSON.stringify(describePlugin(plugin), null, 2)),
);
await Bun.write(
	"dist/boathook.plugin.zh-CN.json",
	withLanguage("zh-CN", () => JSON.stringify(describePlugin(plugin), null, 2)),
);
