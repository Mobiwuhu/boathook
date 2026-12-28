import { dirname, join } from "node:path";
import "@boathook/core/storage";
import { withLocalConfig } from "@boathook/core/config";
import { getLanguage } from "@boathook/i18n";

export async function run(argv: string[]): Promise<void> {
	if (argv[0] === "--boathook-install") {
		// The verified archive supplies the installer. Never load from cwd or an argument.
		const file = join(dirname(process.execPath), "..", "install-state.mjs");
		const { runReleaseInstaller } = await import(file);
		return runReleaseInstaller(argv.slice(1));
	}
	if (argv[0] === "--boathook-trace-viewer" && argv[1]) {
		const { runTraceViewer } = await import("@boathook/core");
		return runTraceViewer(argv[1], argv[2]);
	}
	if (argv[0] === "--boathook-daemon") return dispatch(argv);
	// The installer closes stdin after publishing the registration. A crash
	// also closes the pipe, so the worker can check the actual committed owner.
	if (argv[0] === "--boathook-retention" && process.send)
		await Bun.stdin.text();
	return withLocalConfig(
		() => dispatch(argv),
		argv[0] === "--boathook-retention",
	);
}

async function dispatch(argv: string[]): Promise<void> {
	// Keep the retention process independent of the browser driver and CLI catalog.
	if (argv[0] === "--boathook-retention" && argv[1] && argv.length === 2) {
		const { runSessionRetention } = await import("@boathook/core/daemon");
		await runSessionRetention(argv[1]);
		return;
	}
	const { z } = await import("zod");
	const { localeError: english } = z.locales.en();
	const { localeError: chinese } = z.locales.zhCN();
	z.config({
		customError: (issue) =>
			(getLanguage() === "zh-CN" ? chinese : english)(issue),
	});
	if (argv[0] === "--boathook-daemon") {
		const { runSessionDaemon } = await import("@boathook/core/daemon");
		const { default: pkg } = await import("../package.json");
		await runSessionDaemon(pkg.version);
		return;
	}
	// Build the catalog in withLocalConfig's language context. Bun initializes
	// async ESM imports outside the caller's AsyncLocalStorage scope.
	const cli = require("./command.ts") as typeof import("./command.ts");
	await cli.run(argv);
}

if (import.meta.main) await run(process.argv.slice(2));
