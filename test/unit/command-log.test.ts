import { describe, expect, test } from "bun:test";
import { commandLogger } from "../../packages/core/src/daemon/command-log.ts";
import { createLogger } from "../../packages/core/src/runtime/logger.ts";

const timing = { startedAt: 10, completedAt: 30 };

// Each daemon configures its own log level and output format at startup.
function sample(level: string, format: string, fail: boolean = false) {
	const program = `
    import { commandLogger } from ${JSON.stringify(import.meta.resolve("../../packages/core/src/daemon/command-log.ts"))};
    import { createLogger } from ${JSON.stringify(import.meta.resolve("../../packages/core/src/runtime/logger.ts"))};
    const steps = [];
    const command = commandLogger(createLogger(), "instance", [
      ({step}) => event => steps.push({ ...event, step }),
    ]);
    const trace = command("click");
    const end = trace.start();
    if (${fail}) process.stderr.write = () => { throw new Error("sink failure") };
    trace.bindAction({target: "session", step: "video-only"})(${JSON.stringify(timing)});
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
	test("failed bindings and failed writes cannot block other sinks or change the receipt", () => {
		const received: unknown[] = [];
		const trace = commandLogger(createLogger(), "instance", [
			() => {
				throw new Error("binding failed");
			},
			() => undefined,
			() => (event) => {
				Object.assign(event, { cmd: "changed" });
			},
			() => () => {
				throw new Error("private");
			},
			() => (event) => {
				received.push(event);
			},
		])("example:secret");
		const end = trace.start();
		trace.bindAction({ target: "session", step: "private" })(timing);
		expect(received).toEqual([
			{ ...timing, cmd: "plugin", traceId: expect.any(String) },
		]);
		const response = { ok: true as const, data: "sent" };
		expect(end(response)).toBe(response);
	});

	test("interleaved requests retain their own binding and trace", () => {
		const steps: string[] = [];
		const counts = new Set<string>();
		const command = commandLogger(createLogger(), "instance", [
			({ step }) =>
				step
					? (event) => {
							steps.push(`${event.cmd}/${step}`);
						}
					: undefined,
			() => (event) => {
				counts.add(event.traceId);
			},
		]);
		const a = command("click").bindAction({ target: "session", step: "first" });
		const b = command("title").bindAction({
			target: "session",
			step: "second",
		});
		b(timing);
		command("wait").bindAction({ target: "session" })(timing);
		a(timing);
		expect(steps).toEqual(["title/second", "click/first"]);
		expect(counts.size).toBe(3);
	});
});
