import { describe, expect, test } from "bun:test";
import { commandLogger } from "../../packages/core/src/daemon/command-log.ts";
import { createLogger } from "../../packages/core/src/runtime/logger.ts";

const timing = { startedAt: 10, completedAt: 30 };

// Each daemon configures its own log level and output format at startup.
function sample(level: string, format: string, fail: boolean = false) {
	const program = `
    import { commandLogger } from ${JSON.stringify(import.meta.resolve("../../packages/core/src/daemon/command-log.ts"))};
    import { createLogger } from ${JSON.stringify(import.meta.resolve("../../packages/core/src/runtime/logger.ts"))};
    const command = commandLogger(createLogger(), "instance");
    const trace = command("click");
    const end = trace.start();
    if (${fail}) process.stderr.write = () => { throw new Error("sink failure") };
    const steps = [];
    trace.completed(${JSON.stringify(timing)}, event => steps.push({ ...event, step: "video-only" }));
    const response = end({ ok: false, error: "recovery failed" });
    console.log(JSON.stringify({steps, response}));
  `;
	const run = Bun.spawnSync([process.execPath, "-e", program], {
		env: {
			...process.env,
			BOATHOOK_LOG_LEVEL: level,
			BOATHOOK_LOG_FORMAT: format,
		},
	});
	const logs = run.stderr.toString();
	expect(run.exitCode, logs).toBe(0);
	const { steps, response } = JSON.parse(run.stdout.toString());
	expect(steps).toEqual([
		{
			...timing,
			cmd: "click",
			traceId: expect.any(String),
			step: "video-only",
		},
	]);
	expect(response).toEqual({ ok: false, error: "recovery failed" });
	expect(logs).not.toContain("video-only");
	return { logs, traceId: steps[0].traceId };
}

describe("command log outputs", () => {
	for (const format of ["json", "text"]) {
		test(`${format} diagnostics share the trace but not the recording label`, () => {
			const { logs, traceId } = sample("debug", format);
			const records = logs
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
			expect(records.map((r) => r.traceId)).toEqual([
				traceId,
				traceId,
				traceId,
				traceId,
			]);
			expect(records[2]).toMatchObject({
				cmd: "click",
				instanceId: "instance",
				durationMs: 20,
			});
			expect(records[3]).toMatchObject({ event: "response", ok: false });
			expect(logs).toContain("action.completed");
		});
		test(`${format} filtering and write failures never suppress recording`, () => {
			expect(sample("warn", format).logs).toBe("");
			expect(sample("off", format).logs).toBe("");
			sample("debug", format, true);
		});
	}
	test("a broken recording sink cannot change the receipt or expose plugin identifiers", () => {
		const trace = commandLogger(createLogger(), "instance")("example:secret");
		const end = trace.start();
		let name: string | undefined;
		trace.completed(timing, (event) => {
			name = event.cmd;
			throw new Error("private");
		});
		expect(name).toBe("plugin");
		const response = { ok: true as const, data: "sent" };
		expect(end(response)).toBe(response);
	});
});
