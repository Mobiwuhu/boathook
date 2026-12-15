import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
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

const capturedFlowSchema = z.object({
	version: z.number(),
	name: z.string(),
	origin: z.string(),
	startUrl: z.string(),
	description: z.string().nullish(),
	createdBy: z.object({ tool: z.literal("agent-browser") }),
	steps: z.array(z.object({ requests: z.array(z.unknown()) })),
});

type LoadedFlow =
	| { flow: FlowConfig; error: null }
	| { flow: null; error: string; captured?: { description?: string } };

export function loadFlowFile(filePath: string): LoadedFlow {
	const name = basename(filePath);

	let raw: string;
	try {
		raw = readFileSync(filePath, "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return { flow: null, error: `Flow file not found: ${name}` };
		}
		return { flow: null, error: `Failed to read flow file: ${name}` };
	}

	return parseFlow(raw, name);
}

export function parseFlow(raw: string, name: string): LoadedFlow {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const detail = err instanceof SyntaxError ? err.message : "invalid JSON";
		return {
			flow: null,
			error: `Failed to parse flow file ${name}: ${detail}`,
		};
	}

	const capture = capturedFlowSchema.safeParse(parsed);
	if (capture.success)
		return {
			flow: null,
			error: `Flow ${name} is a captured request flow. Request replay is unavailable.`,
			captured: { description: capture.data.description ?? undefined },
		};

	const result = flowSchema.safeParse(parsed);
	return result.success
		? { flow: result.data, error: null }
		: {
				flow: null,
				error: `Invalid flow file ${name}\n${z.prettifyError(result.error)}`,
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
	captured: Map<string, FlowSource & { description?: string }>;
} {
	const flows: Record<string, FlowConfig> = Object.create(null);
	const seen = new Set<string>();
	const errors: string[] = [];
	const sources = new Map<string, FlowSource>();
	const captured = new Map<string, FlowSource & { description?: string }>();

	for (const dir of dirs) {
		let files: string[];
		try {
			files = readdirSync(dir.path).filter((f) => f.endsWith(".json"));
		} catch {
			errors.push(`Failed to read flows directory: ${dir.path}`);
			continue;
		}

		for (const file of files) {
			const flowName = basename(file, ".json");

			if (!isValidFlowName(flowName)) {
				errors.push(
					`Skipping flow file ${file}: invalid flow name '${flowName}'.`,
				);
				continue;
			}

			// Higher-precedence directory wins
			if (seen.has(flowName)) continue;
			seen.add(flowName);

			const filePath = join(dir.path, file);
			const loaded = loadFlowFile(filePath);
			const source = { path: filePath, directory: dir.type };
			if (loaded.flow) {
				flows[flowName] = loaded.flow;
				sources.set(flowName, source);
			} else if (loaded.captured) {
				captured.set(flowName, { ...source, ...loaded.captured });
			} else {
				errors.push(loaded.error);
			}
		}
	}

	return { flows, errors, sources, captured };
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
	if (isValidFlowName(name)) {
		for (const { path } of discoverFlowDirectories(projectDir)) {
			const file = join(path, `${name}.json`);
			if (existsSync(file)) return loadFlowFile(file);
		}
	}
	return {
		flow: null,
		error:
			"Unknown flow: '" +
			name +
			"'. Run 'boathook flow list' to see available flows.",
	};
}
