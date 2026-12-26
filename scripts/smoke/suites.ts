export const suites = [
	"lifecycle",
	"config",
	"plugins",
	"pages",
	"input",
	"network",
] as const;
export type Suite = (typeof suites)[number];

// A fresh process gives every suite its own scratch directory and fixture server.
async function run(name: string) {
	const proc = Bun.spawn(
		[process.execPath, `${import.meta.dir}/sessions.ts`, name],
		{
			stdout: "inherit",
			stderr: "inherit",
		},
	);
	if ((await proc.exited) !== 0) {
		console.error("Failed smoke suite:", name);
		process.exitCode = 1;
	}
}

if (import.meta.main) {
	const requested = Bun.argv.slice(2);
	if (requested.length) {
		// Wait for every worker, including cleanup, even after a peer fails.
		await Promise.all(requested.map(run));
	} else {
		for (const suite of suites) {
			await run(suite);
			if (process.exitCode) break;
		}
	}
}
