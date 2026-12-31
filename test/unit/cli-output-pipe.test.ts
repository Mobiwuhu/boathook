import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outputModule = join(import.meta.dir, "../../apps/cli/src/cli/output.ts");
let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "bh-out-"));
});

afterEach(() => rm(dir, { recursive: true, force: true }));

test("writeCommandResponse drains large output when stderr is merged into a slow stdout pipe", async () => {
	const payloadSize = 250_000;
	const scriptPath = join(dir, "write-large.ts");
	await Bun.write(
		scriptPath,
		`import { writeCommandResponse } from ${JSON.stringify(outputModule)};
void process.stderr;
const ok = await writeCommandResponse(
	"console",
	{ ok: true, format: "text", data: "x".repeat(${payloadSize}) },
	{},
);
if (!ok) process.exit(2);
`,
	);

	// Merge stderr into stdout (`2>&1 | ...`) and delay the reader past the
	// 64 KiB pipe buffer fill so O_NONBLOCK stdout hits EAGAIN backpressure.
	const shell = `set -o pipefail; "$1" "$2" 2>&1 | (sleep 0.3; wc -c)`;
	const child = Bun.spawn(
		["bash", "-c", shell, "_", process.execPath, scriptPath],
		{
			stdout: "pipe",
			stderr: "pipe",
		},
	);

	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);

	expect(stderr).toBe("");
	expect(code).toBe(0);
	expect(Number(stdout.trim())).toBe(payloadSize + 1);
}, 10_000);

test("writeCommandResponse handles EPIPE cleanly on a closed merged pipe", async () => {
	const scriptPath = join(dir, "write-epipe.ts");
	await Bun.write(
		scriptPath,
		`import { writeCommandResponse } from ${JSON.stringify(outputModule)};
void process.stderr;
const ok = await writeCommandResponse(
	"console",
	{ ok: true, format: "text", data: "x".repeat(250_000) },
	{},
);
if (ok) process.exit(3);
`,
	);

	const shell = `"$1" "$2" 2>&1 | true; exit \${PIPESTATUS[0]}`;
	const child = Bun.spawn(
		["bash", "-c", shell, "_", process.execPath, scriptPath],
		{
			stdout: "pipe",
			stderr: "pipe",
		},
	);

	const [code, stderr] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);

	expect(stderr).toBe("");
	expect(code).toBe(1);
}, 10_000);
