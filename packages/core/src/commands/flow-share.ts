import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import type { FlowConfig } from "../config/schema.ts";
import {
	discoverFlowDirectories,
	isValidFlowName,
	loadFlowFile,
	loadNamedFlow,
	parseFlow,
} from "../flows/loader.ts";
import type { Response } from "../ipc/result.ts";
import { stateRoot } from "../storage/paths.ts";

async function saveFlow(path: string, flow: FlowConfig): Promise<Response> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(flow, null, 2)}\n`, { flag: "wx" });
	return { ok: true, data: path };
}

export type FlowShareAction = "export" | "import" | "publish" | "install";
type FlowShareSource =
	| { action: "export" | "publish"; name: string }
	| { action: "import"; name: string; path: string }
	| { action: "install"; name: string; owner: string; repo: string };

export function planFlowShare(
	action: FlowShareAction,
	target: string,
): FlowShareSource {
	if (action === "install") {
		const [owner, repo, name, ...extra] = target.split("/");
		if (
			!owner ||
			!repo ||
			!name ||
			extra.length ||
			![owner, repo, name].every(isValidFlowName)
		)
			throw new Error(t("commands.flowShare.expectedOwnerRepoFlowName"));
		return { action, owner, repo, name };
	}
	const name = action === "import" ? basename(target, ".json") : target;
	if (!isValidFlowName(name))
		throw new Error(t("commands.flowShare.invalidFlowName", { name }));
	return action === "import"
		? { action, name, path: target }
		: { action, name };
}

async function fromGitHub(
	{ owner, repo, name }: Extract<FlowShareSource, { action: "install" }>,
	signal?: AbortSignal,
): Promise<ReturnType<typeof parseFlow>> {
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
					flow: null,
					error: t("commands.flowShare.failedReadGithubWorkflowHttp", {
						status: response.status,
					}),
				};
			return parseFlow(await response.text(), url);
		}
	}
	return {
		flow: null,
		error: t("commands.flowShare.flowWasNotFoundIn", { name, owner, repo }),
	};
}

export async function handleFlowShare(
	source: FlowShareSource,
	projectDir?: string,
	cwd = process.cwd(),
	signal?: AbortSignal,
): Promise<Response> {
	const { action, name } = source;
	try {
		const { flow, error } =
			action === "install"
				? await fromGitHub(source, signal)
				: action === "import"
					? loadFlowFile(resolve(cwd, source.path))
					: loadNamedFlow(
							name,
							discoverFlowDirectories(projectDir).filter(
								({ type }) => action === "export" || type === "local",
							),
						);
		if (!flow) return { ok: false, error };
		const directory = action === "export" ? cwd : join(stateRoot(), "flows");
		return await saveFlow(join(directory, `${name}.json`), flow);
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
