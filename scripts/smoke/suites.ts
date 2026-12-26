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
	// Keep local runs at two groups at a time. CI specifies a shard.
	const names = requested.length ? requested : suites;
	const width = requested.length || 2;
	for (let i = 0; i < names.length; i += width) {
		// Let every child finish cleanup even if another suite fails.
		await Promise.all(names.slice(i, i + width).map(run));
		if (process.exitCode) break;
	}
}
