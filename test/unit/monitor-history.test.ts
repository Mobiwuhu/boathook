import { expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { showHistory } from "../../packages/core/src/commands/monitor.ts";
import { positiveDurationMs } from "../../packages/core/src/runtime/duration.ts";

test("monitor history applies the site and elapsed time window before the display limit", async () => {
	const dir = await mkdtemp(join(tmpdir(), "boathook-monitor-"));
	const previous = process.env.BOATHOOK_ARTIFACT_DIR;
	try {
		process.env.BOATHOOK_ARTIFACT_DIR = dir;
		setSystemTime(new Date("2026-11-01T01:15:00.000-05:00"));
		const start = {
			site: "qa",
			ts: "2026-11-01T01:45:00.000-04:00",
			status: "pass",
		};
		const end = { ...start, ts: new Date().toISOString(), status: "fail" };
		const rows = [
			start,
			end,
			{ ...start, ts: "2026-11-01T05:44:59.999Z" },
			{ ...start, ts: "2026-11-01T06:15:00.001Z" },
			{ ...start, ts: "invalid" },
			...Array(20).fill({ ...start, site: "other" }),
		];
		await Bun.write(
			join(dir, "monitor/monitor-history.jsonl"),
			rows.map((row) => JSON.stringify(row)).join("\n"),
		);
		const filter = { site: "qa", last: positiveDurationMs.parse("30m") };
		expect(showHistory(filter, true)).toMatchObject({
			ok: true,
			data: [start, end],
		});
		expect(showHistory(filter)).toMatchObject({
			data: expect.stringContaining("50.0% (1/2 checks passed)"),
		});
		expect(showHistory({ site: "absent" }, true)).toMatchObject({ data: [] });
	} finally {
		setSystemTime();
		if (previous === undefined) delete process.env.BOATHOOK_ARTIFACT_DIR;
		else process.env.BOATHOOK_ARTIFACT_DIR = previous;
		await rm(dir, { recursive: true, force: true });
	}
});
