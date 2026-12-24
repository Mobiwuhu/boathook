import { t } from "@boathook/i18n";
import type { AccessibilityNode } from "../browser/refs.ts";

type SnapshotTree = {
	title: string;
	nodes: AccessibilityNode[];
};

export function snapshotFields(node: AccessibilityNode) {
	const { driverRef: _driverRef, children: _children, ...fields } = node;
	return fields;
}

type Row = {
	node: AccessibilityNode;
	path: number[];
	children: Row[];
};

function outline(nodes: AccessibilityNode[]) {
	const rows: Row[] = [];
	function visit(branch: AccessibilityNode[], path: number[] = []): Row[] {
		return branch.map((node, index) => {
			const row: Row = {
				node,
				path: [...path, index],
				children: [],
			};
			rows.push(row);
			if (node.children) row.children = visit(node.children, row.path);
			return row;
		});
	}
	const roots = visit(nodes);
	return { roots, rows };
}

export function compareSnapshotTrees(
	before: SnapshotTree,
	after: SnapshotTree,
) {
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
	const semantic = (row: Row) => JSON.stringify([row.node.role, row.node.name]);
	const oldRank = new Map<Row, number>();
	const newRank = new Map<Row, number>();
	for (const [old, now] of pairs) {
		const left = old?.children ?? previous.roots;
		const right = now?.children ?? current.roots;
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
		left
			.filter((row) => matched.has(row))
			.forEach((row, i) => {
				oldRank.set(row, i);
			});
		right
			.filter((row) => consumed.has(row))
			.forEach((row, i) => {
				newRank.set(row, i);
			});
	}
	const describe = (row: Row) => ({
		path: row.path,
		...snapshotFields(row.node),
	});
	const added = current.rows.filter((row) => !consumed.has(row)).map(describe);
	const removed = previous.rows
		.filter((row) => !matched.has(row))
		.map(describe);
	const changed = [];
	for (const [old, now] of matched) {
		const moved = oldRank.get(old) !== newRank.get(now);
		if (
			moved ||
			JSON.stringify(snapshotFields(old.node)) !==
				JSON.stringify(snapshotFields(now.node))
		) {
			changed.push({
				before: describe(old),
				after: describe(now),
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

export function formatSnapshotChanges(changes: SnapshotChanges) {
	if (!hasSnapshotChanges(changes))
		return t("commands.snapshotDiff.noStructuralChanges");
	let text = "";
	const describe = ({ path, ...fields }: SnapshotChanges["added"][number]) =>
		`${path.join(".")} ${JSON.stringify(fields)}`;
	const lines = [
		...(changes.previousTitle !== undefined
			? [
					t("commands.snapshotDiff.previousTitle", {
						previousTitle: JSON.stringify(changes.previousTitle),
					}),
				]
			: []),
		...changes.removed.map((row) => `- ${describe(row)}`),
		...changes.changed.map(
			({ before, after, moved }) =>
				`${moved ? ">" : "~"} ${describe(before)} → ${describe(after)}`,
		),
		...changes.added.map((row) => `+ ${describe(row)}`),
	];
	for (const line of lines) {
		if (text.length + line.length > 10_000)
			return t("commands.snapshotDiff.moreChangesUseJson", { text });
		text += `${line}\n`;
	}
	return text.trimEnd();
}
