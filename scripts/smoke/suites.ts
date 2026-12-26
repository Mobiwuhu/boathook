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
	// Each suite can start several browsers. Bound contention on three-suite
	// runners without shortening the shard or changing any command deadlines.
	const pending = requested.length ? requested : [...suites];
	async function worker() {
		for (let name = pending.shift(); name !== undefined; name = pending.shift())
			await run(name);
	}
	await Promise.all([worker(), worker()]);
}
