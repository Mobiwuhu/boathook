import { constants } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { CommandError } from "@boathook/plugin-sdk";
import { sessionEvent } from "./events.ts";
import { logHistory, logLimit, privateFile } from "./log.ts";
import { namedId, sessionFilesById } from "./paths.ts";

// A log can grow while it is being read, or exceed the rotation limit in a burst.
async function readLog(path: string) {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
	);
	try {
		const stat = await file.stat();
		if (!privateFile(stat)) return;
		const size = Math.min(stat.size, logLimit);
		const bytes = Buffer.allocUnsafe(size);
		const { bytesRead } = await file.read(bytes, 0, size, stat.size - size);
		return {
			text: bytes.toString("utf8", 0, bytesRead),
			truncated: bytesRead < stat.size,
		};
	} finally {
		await file.close();
	}
}

function parseLine(line: string, commands: ReadonlySet<string>) {
	// Human logs prefix the same JSON context with a translated message.
	const start = line.indexOf("{");
	if (start < 0 || line.length > 4096 || !line.includes('"event"')) return;
	try {
		const parsed = sessionEvent.safeParse(JSON.parse(line.slice(start)));
		if (!parsed.success) return;
		const data = parsed.data;
		if ("cmd" in data && !commands.has(data.cmd) && data.cmd !== "plugin")
			return;
		return data;
	} catch {
		return;
	}
}

// Export is offline. Never load saved state, query a daemon or include another session's logs.
export async function exportSessionLogs(
	name: string,
	out: string,
	commands: ReadonlySet<string>,
) {
	const { dir, logPath } = sessionFilesById(namedId(name));
	const missing = () =>
		new CommandError("NO_SESSION_LOGS", t("session.diagnostics.noEvents"));
	for (const directory of [dirname(dir), dir]) {
		const info = await lstat(directory).catch(() => undefined);
		if (!info?.isDirectory() || info.uid !== process.getuid?.())
			throw missing();
	}
	const summary = {
		files: 0,
		events: 0,
		omittedLines: 0,
		skippedFiles: 0,
		truncatedFiles: 0,
	};
	const events: string[] = [];
	for (let index = logHistory; index >= 0; index--) {
		const path = index ? `${logPath}.${index}` : logPath;
		const log = await readLog(path).catch((error: NodeJS.ErrnoException) =>
			error.code === "ENOENT" ? null : undefined,
		);
		if (log === null) continue;
		if (!log) {
			summary.skippedFiles++;
			continue;
		}
		summary.files++;
		if (log.truncated) summary.truncatedFiles++;
		for (const [line] of log.text.matchAll(/[^\n]+/g)) {
			const event = parseLine(line, commands);
			if (!event) {
				summary.omittedLines++;
				continue;
			}
			events.push(JSON.stringify(event));
		}
	}
	if (!events.length) throw missing();
	summary.events = events.length;
	const archive = new Bun.Archive(
		{
			"summary.json": `${JSON.stringify(summary, null, 2)}\n`,
			"events.jsonl": `${events.join("\n")}\n`,
		},
		{ format: "zip" },
	);
	const path = resolve(out);
	const bytes = await archive.bytes();
	const file = await open(path, "wx", 0o600).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "EEXIST")
				throw new CommandError(
					"OUTPUT_EXISTS",
					t("session.diagnostics.outputExists"),
				);
			throw error;
		},
	);
	try {
		await file.writeFile(bytes);
	} catch (error) {
		await rm(path, { force: true });
		throw error;
	} finally {
		await file.close();
	}
	return { path, ...summary };
}
