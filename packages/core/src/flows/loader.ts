import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { t } from "@boathook/i18n";
import { z } from "incur";
import { type FlowConfig, flowSchema } from "../config/schema.ts";
import { stateRoot } from "../storage/paths.ts";

export type FlowSource = { path: string; directory: "local" | "global" };

export type FlowDirectory = {
	path: string;
	type: "local" | "global";
};

const VALID_FLOW_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isValidFlowName(name: string): boolean {
	return VALID_FLOW_NAME_RE.test(name);
}

/**
 * Discover flow directories in precedence order (local first, then global).
 */
export function discoverFlowDirectories(
	projectDir?: string,
	globalFlowsDir = join(stateRoot(), "flows"),
): FlowDirectory[] {
	const dirs: FlowDirectory[] = [];

	if (projectDir) {
		const localFlowsDir = join(projectDir, "flows");
		if (existsSync(localFlowsDir)) {
			dirs.push({ path: localFlowsDir, type: "local" });
		}
	}

	if (globalFlowsDir !== dirs[0]?.path && existsSync(globalFlowsDir)) {
		dirs.push({ path: globalFlowsDir, type: "global" });
	}

	return dirs;
}

/**
 * Load and validate a single flow JSON file.
 */
type LoadedFlow =
	| { flow: FlowConfig; error: null }
	| { flow: null; error: string };

export function loadFlowFile(filePath: string): LoadedFlow {
	const name = basename(filePath);

	let raw: string;
	try {
		raw = readFileSync(filePath, "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return {
				flow: null,
				error: t("flows.loader.flowFileNotFound", { name }),
			};
		}
		return {
			flow: null,
			error: t("flows.loader.failedReadFlowFile", { name }),
		};
	}

	return parseFlow(raw, name);
}

export function parseFlow(raw: string, name: string): LoadedFlow {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const detail =
			err instanceof SyntaxError ? err.message : t("flows.loader.invalidJson");
		return {
			flow: null,
			error: t("flows.loader.failedParseFlowFile", { name, detail }),
		};
	}

	const result = flowSchema.safeParse(parsed);
	return result.success
		? { flow: result.data, error: null }
		: {
				flow: null,
				error: t("flows.loader.invalidFlowFile", {
					name,
					prettifyError: z.prettifyError(result.error),
				}),
			};
}

/**
 * Load all flow files from the given directories.
 * Earlier directories take precedence over later ones.
 */
export function loadFlowsFromDirectories(dirs: FlowDirectory[]): {
	flows: Record<string, FlowConfig>;
	errors: string[];
	sources: Map<string, FlowSource>;
} {
	const flows: Record<string, FlowConfig> = Object.create(null);
	const seen = new Set<string>();
	const errors: string[] = [];
	const sources = new Map<string, FlowSource>();

	for (const dir of dirs) {
		let files: string[];
		try {
			files = readdirSync(dir.path).filter((f) => f.endsWith(".json"));
		} catch {
			errors.push(
				t("flows.loader.failedReadFlowsDirectory", { path: dir.path }),
			);
			continue;
		}

		for (const file of files) {
			const flowName = basename(file, ".json");

			if (!isValidFlowName(flowName)) {
				errors.push(
					t("flows.loader.skippingFlowFileInvalidFlowName", { file, flowName }),
				);
				continue;
			}

			// Higher-precedence directory wins
			if (seen.has(flowName)) continue;
			seen.add(flowName);

			const filePath = join(dir.path, file);
			const { flow, error } = loadFlowFile(filePath);

			if (error) {
				errors.push(error);
				continue;
			}

			if (flow) {
				flows[flowName] = flow;
				sources.set(flowName, {
					path: filePath,
					directory: dir.type,
				});
			}
		}
	}

	return { flows, errors, sources };
}

export function isFlowPath(name: string): boolean {
	return isAbsolute(name) || name.includes("/") || name.includes("\\");
}

export function resolveFlow(
	name: string,
	projectDir?: string,
	cwd = process.cwd(),
): LoadedFlow {
	if (isFlowPath(name)) return loadFlowFile(resolve(cwd, name));
	return loadNamedFlow(name, discoverFlowDirectories(projectDir));
}

export function loadNamedFlow(
	name: string,
	directories: FlowDirectory[],
): LoadedFlow {
	if (isValidFlowName(name)) {
		for (const { path } of directories) {
			const file = join(path, `${name}.json`);
			if (existsSync(file)) return loadFlowFile(file);
		}
	}
	return {
		flow: null,
		error:
			t("flows.loader.unknownFlow") +
			name +
			t("flows.loader.runFlowListSeeAvailableFlows"),
	};
}
