import {
	type AccessibilityNode,
	captureSnapshot,
	isInteractive,
	isStructural,
	type RefEntry,
	type SnapshotMode,
} from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

const MAX_OUTPUT_LENGTH = 10_000;

function shouldIncludeNode(
	node: AccessibilityNode,
	mode: SnapshotMode,
): boolean {
	if (mode === "full") return true;

	if (isInteractive(node.role)) {
		return node.name !== "";
	}

	if (mode === "inclusive") {
		return isStructural(node.role) && node.name !== "";
	}

	return false;
}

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
		const interactive = isInteractive(node.role);

		let line: string;

		if (interactive && node.name) {
			const matchingRef = nodeRefs.get(node);
			if (matchingRef) {
				const entry = refMap.get(matchingRef);
				const dupSuffix =
					entry && entry.totalMatches > 1
						? ` (${entry.nthMatch + 1} of ${entry.totalMatches})`
						: "";
				line = `${indent}${matchingRef} [${node.role}] "${node.name}"${dupSuffix}`;
			} else {
				line = `${indent}[${node.role}] "${node.name}"`;
			}
		} else {
			let roleDisplay = node.role;
			if (node.role === "heading" && node.level) {
				roleDisplay = `heading, level=${node.level}`;
			}
			if (node.name) {
				line = `${indent}[${roleDisplay}] "${node.name}"`;
			} else {
				line = `${indent}[${roleDisplay}]`;
			}
		}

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
		identity?: { tabId: string; snapshotId: string };
	},
): Promise<Response> {
	const mode = options?.mode ?? "default";

	try {
		return await captureSnapshot(
			page,
			mode,
			(title, nodes, refs, nodeRefs): Response => {
				if (options?.json) {
					return jsonResponse({
						...options.identity,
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
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
