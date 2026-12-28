import { dirname, resolve } from "node:path";
import { builtinContracts, flagsOf } from "@boathook/core/client";
import { storageSchema } from "@boathook/core/storage";
import { t } from "@boathook/i18n";

// Bun otherwise resolves require.resolve(package.json) to the build machine's
// absolute path. Bundle the actual driver manifest alongside the executable.
const manifest = Bun.resolveSync(
	"playwright-core/package.json",
	import.meta.dir,
);
const metafile = process.argv
	.find((arg) => arg.startsWith("--metafile="))
	?.slice(11);
const commands = builtinContracts();
for (const command of commands) flagsOf(command);
const result = await Bun.build({
	define: {
		"import.meta.boathookSchema": JSON.stringify(storageSchema),
		BOATHOOK_COMMANDS: JSON.stringify(commands),
	},
	entrypoints: [
		"standalone.ts",
		"../../packages/core/src/daemon/watchdog.ts",
		"../../packages/core/src/commands/pattern-filter-worker.ts",
		"../../packages/core/src/commands/script-worker.ts",
		"../../packages/core/src/browser/intercept-worker.ts",
	],
	target: "bun",
	format: "esm",
	tsconfig: "../../tsconfig.product.json",
	external: ["electron", "chromium-bidi"],
	compile: {
		outfile: "../../dist/boathook",
		assets: [resolve(dirname(manifest), "lib/vite/traceViewer")],
		aot: true,
		aotAllowCodeFromDisk: true,
		autoloadPackageJson: true,
	},
	naming: { entry: "[name].[ext]", asset: "driver/[name].[ext]" },
	metafile: !!metafile,
	plugins: [
		{
			name: "bundled-manifest",
			setup(build) {
				build.onResolve(
					{ filter: /package\.json$/ },
					({ kind, resolveDir, path }) => {
						if (
							kind === "require-resolve" &&
							resolve(resolveDir, path) === manifest
						)
							return { path: "./driver/package.json", external: true };
					},
				);
			},
		},
	],
});
if (!result.success)
	throw new AggregateError(result.logs, t("cli.build.cliBuildFailed"));
if (metafile && result.metafile)
	await Bun.write(metafile, JSON.stringify(result.metafile));
