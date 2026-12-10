import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { FlowConfig } from "../config/schema.ts";
import {
	isValidFlowName,
	loadFlowFile,
	loadFlowsFromDirectories,
	parseFlow,
	resolveFlow,
} from "../flows/loader.ts";
import type { Response } from "../ipc/result.ts";
import { stateRoot } from "../storage/paths.ts";

function sharedFlowsDirectory(): string {
	return join(stateRoot(), "flows");
}

async function saveFlow(path: string, flow: FlowConfig): Promise<Response> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(flow, null, 2)}\n`, { flag: "wx" });
	return { ok: true, data: path };
}

function installFlow(name: string, flow: FlowConfig): Promise<Response> {
	return saveFlow(join(sharedFlowsDirectory(), `${name}.json`), flow);
}

async function fromGitHub(
	shorthand: string,
	signal?: AbortSignal,
): Promise<Response> {
	const [owner, repo, name = "default", ...extra] = shorthand.split("/");
	if (
		!owner ||
		!repo ||
		extra.length ||
		![owner, repo, name].every(isValidFlowName)
	)
		return { ok: false, error: "Expected <owner/repo/flow-name>." };
	for (const branch of ["main", "master"]) {
		for (const directory of ["flows/", ""]) {
			const url =
				"https://raw.githubusercontent.com/" +
				owner +
				"/" +
				repo +
				"/" +
				branch +
				"/" +
				directory +
				name +
				".json";
			const response = await fetch(url, { signal });
			if (response.status === 404) continue;
			if (!response.ok)
				return {
					ok: false,
					error: `读取 GitHub 流程失败，HTTP ${response.status}。`,
				};
			const { flow, error } = parseFlow(await response.text(), url);
			return flow ? installFlow(name, flow) : { ok: false, error };
		}
	}
	return {
		ok: false,
		error: `Flow '${name}' was not found in ${owner}/${repo}.`,
	};
}

export async function handleFlowShare(
	args: string[],
	projectDir?: string,
	cwd = process.cwd(),
	signal?: AbortSignal,
): Promise<Response> {
	const [action, target, ...extra] = args;
	try {
		if (action === "list" && target === undefined) {
			const { flows, errors } = loadFlowsFromDirectories([
				{ path: sharedFlowsDirectory(), type: "global" },
			]);
			return {
				ok: true,
				data:
					[...Object.keys(flows), ...errors].join("\n") ||
					"No shared flows installed.",
			};
		}
		if (!target || extra.length)
			return { ok: false, error: "Run 'boathook help flow-share' for usage." };
		if (action === "install") return await fromGitHub(target, signal);
		if (action === "import") {
			const source = resolve(cwd, target);
			const name = basename(source, ".json");
			if (!isValidFlowName(name))
				return { ok: false, error: `Invalid flow name: ${name}` };
			const { flow, error } = loadFlowFile(source);
			return flow ? await installFlow(name, flow) : { ok: false, error };
		}
		if (action === "export" || action === "publish") {
			const { flow, error } = resolveFlow(target, projectDir, cwd);
			if (!flow) return { ok: false, error };
			const name = basename(target, ".json");
			return action === "export"
				? await saveFlow(join(cwd, `${name}.json`), flow)
				: await installFlow(name, flow);
		}
		return { ok: false, error: "Run 'boathook help flow-share' for usage." };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
