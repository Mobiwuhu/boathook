import {
	type AccessibilityNode,
	indexRefs,
	publishRefs,
	type SnapshotMode,
} from "../../packages/core/src/browser/refs.ts";

// The injected driver gives each node its own ref, including repeated names.
export function assignRefs(
	tree: AccessibilityNode | AccessibilityNode[],
	mode: SnapshotMode,
) {
	let seq = 0;
	function linked(node: AccessibilityNode): AccessibilityNode {
		return {
			...node,
			attrs: { ...node.attrs, ref: `e${++seq}` },
			children: node.children?.map(linked),
		};
	}
	const nodes = Array.isArray(tree) ? tree.map(linked) : linked(tree);
	const refs = indexRefs(nodes, mode);
	publishRefs(refs, []);
	return refs;
}

export function documentFixture() {
	return { evaluate: async () => true, dispose: async () => {} };
}
