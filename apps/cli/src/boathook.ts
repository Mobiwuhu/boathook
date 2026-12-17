// Keep the retention process independent of the browser driver and CLI catalog.
export async function run(argv: string[]): Promise<void> {
	if (argv[0] === "--boathook-retention" && argv[1] && argv.length === 2) {
		const { runSessionRetention } = await import("@boathook/core/daemon");
		await runSessionRetention(argv[1]);
		return;
	}
	if (argv[0] === "--boathook-daemon") {
		const { runSessionDaemon } = await import("@boathook/core/daemon");
		await runSessionDaemon();
		return;
	}
	const cli = await import("./command.ts");
	await cli.run(argv);
}

if (import.meta.main) await run(process.argv.slice(2));
