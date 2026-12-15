import type { AccessibilityNode } from "../browser/refs.ts";
import type { SnapshotTree } from "../browser/snapshot-history.ts";

export function snapshotFields(node: AccessibilityNode) {
	const { attrs: _attrs, children: _children, ...fields } = node;
	return fields;
}

type Row = {
	node: AccessibilityNode;
	parent?: Row;
	path: number[];
	children: Row[];
};

function outline(nodes: AccessibilityNode[]) {
	const rows: Row[] = [];
	function visit(branch: AccessibilityNode[], parent?: Row): Row[] {
		return branch.map((node, index) => {
			const row: Row = {
				node,
				parent,
				path: [...(parent?.path ?? []), index],
				children: [],
			};
			rows.push(row);
			if (node.children) row.children = visit(node.children, row);
			return row;
		});
	}
	const roots = visit(nodes);
	return { roots, rows };
}

export function compareSnapshotTrees(
	before: SnapshotTree,
	after: SnapshotTree,
	options: {
		sameDocument?: boolean;
		refs?: WeakMap<AccessibilityNode, string>;
	} = {},
) {
	const reference = (row: Row) => row.node.attrs?.ref;
	const previous = outline(before.nodes);
	const current = outline(after.nodes);
	const matched = new Map<Row, Row>();
	const consumed = new Set<Row>();
	const pairs: [Row | undefined, Row | undefined][] = [[undefined, undefined]];
	function match(old: Row, now: Row) {
		matched.set(old, now);
		consumed.add(now);
		pairs.push([old, now]);
	}
	if (options.sameDocument) {
		const refs = new Map(current.rows.map((row) => [reference(row), row]));
		for (const old of previous.rows) {
			const ref = reference(old);
			const now = ref && refs.get(ref);
			if (now) match(old, now);
		}
	}
	const semantic = (row: Row) => JSON.stringify([row.node.role, row.node.name]);
	const oldRank = new Map<Row, number>();
	const newRank = new Map<Row, number>();
	for (const [old, now] of pairs) {
		const left = old?.children ?? previous.roots;
		const right = now?.children ?? current.roots;
		// Driver refs can change when an accessible name or state changes.
		// Keep exact siblings first, then pair remaining roles at the same position.
		const buckets = new Map<string, Row[]>();
		for (const row of right) {
			if (consumed.has(row)) continue;
			const id = semantic(row);
			const bucket = buckets.get(id);
			if (bucket) bucket.push(row);
			else buckets.set(id, [row]);
		}
		const offsets = new Map<string, number>();
		for (const row of left) {
			if (matched.has(row)) continue;
			const id = semantic(row);
			const index = offsets.get(id) ?? 0;
			const next = buckets.get(id)?.[index];
			if (next) {
				match(row, next);
				offsets.set(id, index + 1);
			}
		}
		for (const [index, row] of left.entries()) {
			const next = right[index];
			if (
				next &&
				row.node.role === next.node.role &&
				!matched.has(row) &&
				!consumed.has(next)
			)
				match(row, next);
		}
		const siblings = left.filter((row) => {
			const next = matched.get(row);
			return next && next.parent === now;
		});
		const ordered = new Set(siblings.map((row) => matched.get(row)));
		siblings.forEach((row, i) => {
			oldRank.set(row, i);
		});
		right
			.filter((row) => ordered.has(row))
			.forEach((row, i) => {
				newRank.set(row, i);
			});
	}
	const describe = (row: Row, refs?: WeakMap<AccessibilityNode, string>) => ({
		path: row.path,
		...snapshotFields(row.node),
		ref: refs?.get(row.node),
	});
	const added = current.rows
		.filter((row) => !consumed.has(row))
		.map((row) => describe(row, options.refs));
	const removed = previous.rows
		.filter((row) => !matched.has(row))
		.map((row) => describe(row));
	const changed = [];
	for (const [old, now] of matched) {
		const oldParent = old.parent && matched.get(old.parent);
		const moved =
			(old.parent && !oldParent) ||
			oldParent !== now.parent ||
			oldRank.get(old) !== newRank.get(now);
		if (
			moved ||
			JSON.stringify(snapshotFields(old.node)) !==
				JSON.stringify(snapshotFields(now.node))
		) {
			changed.push({
				before: describe(old),
				after: describe(now, options.refs),
				...(moved ? { moved: true } : {}),
			});
		}
	}
	return {
		added,
		changed,
		removed,
		...(before.title !== after.title ? { previousTitle: before.title } : {}),
	};
}

export type SnapshotChanges = ReturnType<typeof compareSnapshotTrees>;

export function hasSnapshotChanges(changes: SnapshotChanges) {
	return (
		changes.previousTitle !== undefined ||
		!!(changes.added.length || changes.removed.length || changes.changed.length)
	);
}

export function snapshotReferences(
	nodes: AccessibilityNode[],
	refs: WeakMap<AccessibilityNode, string>,
) {
	return outline(nodes).rows.flatMap(({ node, path }) => {
		const ref = refs.get(node);
		return ref ? [{ path, ref }] : [];
	});
}

export function formatSnapshotChanges(
	changes: SnapshotChanges,
	header = "",
	displayed?: Set<string>,
) {
	if (!hasSnapshotChanges(changes)) return `${header}No structural changes.`;
	let text = header;
	const describe = ({
		path,
		ref,
		...fields
	}: SnapshotChanges["added"][number]) =>
		[ref, path.join("."), JSON.stringify(fields)].filter(Boolean).join(" ");
	const rows: { line: string; ref?: string }[] = [
		...(changes.previousTitle !== undefined
			? [{ line: `Previous title ${JSON.stringify(changes.previousTitle)}` }]
			: []),
		...changes.removed.map((row) => ({ line: `- ${describe(row)}` })),
		...changes.changed.map(({ before, after, moved }) => ({
			line: `${(moved ? "> " : "~ ") + describe(before)} → ${describe(after)}`,
			ref: after.ref,
		})),
		...changes.added.map((row) => ({
			line: `+ ${describe(row)}`,
			ref: row.ref,
		})),
	];
	for (const row of rows) {
		if (text.length + row.line.length > 10_000)
			return `${text}[... more changes. Use --json.]`;
		text += `${row.line}\n`;
		if (row.ref) displayed?.add(row.ref);
	}
	return text.trimEnd();
}
