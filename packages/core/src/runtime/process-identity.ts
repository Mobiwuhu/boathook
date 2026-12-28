import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { t } from "@boathook/i18n";

export function instanceArgument(socket: string, id: string): string {
	const identity = createHash("sha256").update(socket).update("\0").update(id);
	return `--boathook-instance=${identity.digest("hex")}`;
}

// Linux Chrome can replace argv with a single process title. Split that
// representation only at flag boundaries so a profile may contain spaces.
export function linuxProcessArguments(cmdline: string) {
	const raw = cmdline.replace(/\0+$/, "");
	return raw.includes("\0") ? raw.split("\0") : raw.split(/ (?=--)/);
}

export function inspectProcess(pid: number) {
	if (process.platform === "linux") {
		const directory = `/proc/${pid}`;
		try {
			if (statSync(directory).uid !== process.getuid?.()) return undefined;
			const stat = readFileSync(`${directory}/stat`, "utf8");
			const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (state === "Z" || state === "X") return undefined;
			const args = linuxProcessArguments(
				readFileSync(`${directory}/cmdline`, "utf8"),
			);
			return {
				group: Number(group),
				hasArgument: (arg: string) => args.includes(arg),
			};
		} catch (error) {
			// procfs returns ENOENT before open or ESRCH if the process exits before read.
			const { code } = error as NodeJS.ErrnoException;
			if (code === "ENOENT" || code === "ESRCH") return undefined;
			throw error;
		}
	}
	const ps = Bun.spawnSync(
		["/bin/ps", "-ww", "-p", String(pid), "-o", "uid=,pgid=,stat=,command="],
		{ stderr: "ignore", timeout: 1_000 },
	);
	const row = ps.stdout.toString().trim();
	if (!row && ps.exitCode === 1) return undefined;
	const fields = row.match(/^(\d+)\s+(\d+)\s+(\S+)(?:\s+(.+))?$/);
	if (!ps.success || !fields)
		throw new Error(
			t("runtime.processIdentity.failedReadProcessIdentifierPleaseTry"),
		);
	const [, uid, group, state, command] = fields;
	if (Number(uid) !== process.getuid?.() || state?.startsWith("Z"))
		return undefined;
	if (!command)
		throw new Error(
			t("runtime.processIdentity.failedReadProcessArgumentsPleaseTry"),
		);
	return {
		group: Number(group),
		hasArgument: (arg: string) => `${command} `.includes(` ${arg} `),
	};
}

export function signalProcess(
	pid: number,
	signal: "SIGTERM" | "SIGKILL" | "SIGUSR2",
): boolean {
	try {
		return process.kill(pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		return false;
	}
}
