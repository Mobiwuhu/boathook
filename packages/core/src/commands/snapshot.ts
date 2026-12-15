import {
	type AccessibilityNode,
	captureSnapshot,
	type RefEntry,
	type SnapshotMode,
	shouldIncludeNode,
} from "../browser/refs.ts";
import type { DocumentRoot, TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

const MAX_OUTPUT_LENGTH = 10_000;

type JsonNode = {
	role: string;
	name: string;
	ref?: string;
	level?: number;
	children?: JsonNode[];
};

function filterNodes(
	nodes: AccessibilityNode[],
	mode: SnapshotMode,
	refs?: WeakMap<AccessibilityNode, string>,
): JsonNode[] {
	const result: JsonNode[] = [];

	for (const node of nodes) {
		if (shouldIncludeNode(node, mode)) {
			const jsonNode: JsonNode = {
				role: node.role,
				name: node.name,
				ref: refs?.get(node),
			};
			if (node.level) jsonNode.level = node.level;
			if (node.children) {
				const children = filterNodes(node.children, mode, refs);
				if (children.length > 0) jsonNode.children = children;
			}
			result.push(jsonNode);
		} else if (node.children) {
			result.push(...filterNodes(node.children, mode, refs));
		}
	}

	return result;
}

function formatTree(
	nodes: AccessibilityNode[],
	refMap: Map<string, RefEntry>,
	nodeRefs: WeakMap<AccessibilityNode, string>,
	mode: SnapshotMode,
): string[] {
	const lines: string[] = [];

	function walk(node: AccessibilityNode, depth: number): void {
		if (!shouldIncludeNode(node, mode)) {
			// Still walk children
			if (node.children) {
				for (const child of node.children) {
					walk(child, depth);
				}
			}
			return;
		}

		const indent = "  ".repeat(depth);
		const ref = nodeRefs.get(node);
		const entry = ref ? refMap.get(ref) : undefined;
		const role =
			node.role === "heading" && node.level
				? `heading, level=${node.level}`
				: node.role;
		const duplicate =
			entry && entry.totalMatches > 1
				? ` (${entry.nthMatch + 1} of ${entry.totalMatches})`
				: "";
		const name = node.name ? ` "${node.name}"` : "";
		const line = `${indent}${ref ? `${ref} ` : ""}[${role}]${name}${duplicate}`;
		lines.push(line);

		if (node.children) {
			for (const child of node.children) {
				walk(child, depth + 1);
			}
		}
	}

	for (const node of nodes) {
		walk(node, 0);
	}

	return lines;
}

export async function handleSnapshot(
	page: DocumentRoot,
	options?: {
		mode?: SnapshotMode;
		json?: boolean;
		identity?: TabState["identity"];
	},
): Promise<Response> {
	const mode = options?.mode ?? "default";

	try {
		const snapshot = options?.identity && {
			tabId: options.identity.id,
			snapshotId: `s-${crypto.randomUUID()}`,
		};
		const response = await captureSnapshot(
			page,
			mode,
			(title, nodes, refs, nodeRefs, version): Response => {
				if (options?.json) {
					return jsonResponse({
						...snapshot,
						...version,
						title,
						nodes: filterNodes(nodes, mode, nodeRefs),
					});
				}

				// Format the tree
				const lines = formatTree(nodes, refs, nodeRefs, mode);

				// Build output with page header
				let output = `[page] "${title}"\n\n`;

				for (let i = 0; i < lines.length; i++) {
					const next = `${lines[i]}\n`;
					if (output.length + next.length > MAX_OUTPUT_LENGTH) {
						const remaining = lines.length - i;
						output += `[... ${remaining} more elements, use -f for full tree]\n`;
						break;
					}
					output += next;
				}

				return { ok: true, data: output.trimEnd() };
			},
		);
		if (options?.identity && response.ok)
			options.identity.snapshotId = snapshot?.snapshotId;
		return response;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
