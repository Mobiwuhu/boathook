import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { activateRetention } from "../packages/core/src/session/retention-worker.ts";
import { assertUpgradeCompatibility } from "../packages/core/src/session/upgrade-compatibility.ts";

type RunningSession = { name: string; state: "running"; pid: number };
type Session = RunningSession | { name: string; state: "stopped" | "unknown" };

const [entry, mode] = process.argv.slice(2);
const env: NodeJS.ProcessEnv = { ...process.env, BOATHOOK_SESSION: "" };
delete env.BUN_BE_BUN;

function isSession(value: unknown): value is Session {
	if (!value || typeof value !== "object") return false;
	const { name, state, pid } = value as Record<string, unknown>;
	return (
		typeof name === "string" &&
		/^[a-z0-9][a-z0-9_.-]*$/i.test(name) &&
		(state === "stopped" ||
			state === "unknown" ||
			(state === "running" &&
				typeof pid === "number" &&
				Number.isSafeInteger(pid) &&
				pid > 0))
	);
}

async function previousCommand(...args: string[]): Promise<unknown> {
	if (!entry) throw new Error("找不到升级前的 boathook 命令入口。");
	const child = Bun.spawn([entry, "--json", ...args], {
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, output, errors] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	let result: {
		ok?: boolean;
		data?: unknown;
		error?: { message?: string };
	} | null;
	try {
		result = JSON.parse(output);
	} catch {
		throw new Error(errors.trim() || "无法读取旧版 boathook 的命令回执。");
	}
	if (code !== 0 || result?.ok !== true)
		throw new Error(
			result?.error?.message ??
				(errors.trim() || "旧版 boathook 命令执行失败。"),
		);
	return result.data;
}

async function runningSessions(): Promise<RunningSession[]> {
	const sessions = await previousCommand("session", "list");
	if (!Array.isArray(sessions) || !sessions.every(isSession))
		throw new Error("旧版 boathook 返回了无效的会话列表。");
	const unknown = sessions.filter(({ state }) => state === "unknown");
	if (unknown.length)
		throw new Error(
			"无法确认会话状态：" +
				unknown.map(({ name }) => name).join("、") +
				"。请确认这些会话已停止后重试。",
		);
	return sessions.filter(
		(session): session is RunningSession => session.state === "running",
	);
}

async function confirm(names: string): Promise<boolean> {
	writeFileSync(
		"/dev/tty",
		`将关闭正在运行的会话：${names}。浏览器资料和标签页会保存。\n关闭这些会话并继续升级？[y/N] `,
	);
	const lines = createInterface({ input: process.stdin });
	try {
		for await (const line of lines) return /^y(es)?$/i.test(line.trim());
		return false;
	} finally {
		lines.close();
	}
}

// The installed executable owns its daemons. Resolve its management paths
// from its own catalog before stopping the first approved process.
async function shutdownCommands() {
	const catalog = (await previousCommand("--llms-full")) as {
		commands?: { name: string }[];
	};
	function resolve(action: string) {
		const matches = catalog.commands?.filter(
			({ name }) => name === action || name === `session ${action}`,
		);
		if (matches?.length !== 1 || !matches[0])
			throw new Error(`Cannot determine installed command for ${action}`);
		return matches[0].name.split(" ");
	}
	return { status: resolve("status"), stop: resolve("stop") };
}

async function stopForUpgrade() {
	const running = await runningSessions();
	if (!running.length) return;
	const names = running.map(({ name }) => name).join("、");
	if (mode === "--check-stopped")
		throw new Error(`会话仍在运行，已保留旧版：${names}。请重新执行升级。`);
	if (mode !== "--yes") {
		if (!process.stdin.isTTY)
			throw new Error(
				"升级需要关闭会话：" +
					names +
					"。请传入 --yes 确认，或先停止这些会话。",
			);
		if (!(await confirm(names)))
			throw new Error("已取消升级，继续使用当前版本。");
	}

	const approved = new Map(running.map(({ name, pid }) => [name, pid]));
	const current = await runningSessions();
	if (current.some(({ name, pid }) => approved.get(name) !== pid))
		throw new Error("运行中的会话已变化，请重新执行升级。");
	const commands = await shutdownCommands();
	const stopped: string[] = [];
	for (const { name, pid } of current) {
		try {
			const session = await previousCommand(...commands.status, name);
			if (
				!isSession(session) ||
				session.name !== name ||
				session.state === "unknown"
			)
				throw new Error("无法确认当前会话状态。");
			let receipt: unknown;
			if (session.state === "running") {
				if (session.pid !== pid)
					throw new Error(`会话 ${name} 已重开，请重新确认升级。`);
				receipt = await previousCommand(...commands.stop, name);
			}
			stopped.push(name);
			if (
				receipt &&
				typeof receipt === "object" &&
				"checkpoint" in receipt &&
				receipt.checkpoint === "retained"
			)
				throw new Error("会话已退出并保留了上次保存的标签页，请确认后重试。");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const pending = current
				.filter(({ name }) => !stopped.includes(name))
				.map(({ name }) => name);
			throw new Error(
				"会话 " +
					name +
					" 未完成正常关停，已保留旧版。" +
					message +
					"\n已停止：" +
					(stopped.join("、") || "无") +
					"\n尚未确认停止：" +
					pending.join("、"),
			);
		}
	}
}

async function activate() {
	const [target, source] = process.argv.slice(4);
	if (!entry || !target) throw new Error("缺少待切换的 boathook 入口。");
	await activateRetention(entry, source ?? target, async () => {
		const link = Bun.spawn(
			[
				"bash",
				join(import.meta.dir, "install-entry.sh"),
				target,
				...(source ? [source] : []),
			],
			{
				env,
				stdout: "inherit",
				stderr: "inherit",
			},
		);
		if ((await link.exited) !== 0) throw new Error("切换 boathook 入口失败。");
	});
}

try {
	if (mode === "--activate") await activate();
	else {
		await assertUpgradeCompatibility();
		if (mode !== "--inspect") await stopForUpgrade();
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
