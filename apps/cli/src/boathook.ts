import { pathToFileURL } from "node:url";
import { withLocalConfig } from "@boathook/core/config";
import { getLanguage } from "@boathook/i18n";

export async function run(argv: string[]): Promise<void> {
	if (argv[0] === "--boathook-install") {
		const { runReleaseInstaller } = await import("./cli/install-release.ts");
		return runReleaseInstaller(argv.slice(1));
	}
	if (argv[0] === "--boathook-trace-viewer" && argv[1]) {
		const entry = argv[1];
		const args = argv.slice(2);
		process.argv = [process.execPath, entry, "show-trace", ...args];
		await import(pathToFileURL(entry).href);
		return;
	}
	if (argv[0] === "--boathook-daemon") return dispatch(argv);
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
	const { z } = await import("incur");
	const { localeError: english } = z.locales.en();
	const { localeError: chinese } = z.locales.zhCN();
	z.config({
		customError: (issue) =>
			(getLanguage() === "zh-CN" ? chinese : english)(issue),
	});
	if (argv[0] === "--boathook-daemon") {
		const { runSessionDaemon } = await import("@boathook/core/daemon");
		await runSessionDaemon();
		return;
	}
	const cli = await import("./command.ts");
	await cli.run(argv);
}

if (import.meta.main) await run(process.argv.slice(2));
