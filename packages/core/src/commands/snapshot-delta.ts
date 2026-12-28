import { diffLines } from "diff";
import { diff } from "just-diff";
import type { SnapshotBaseline } from "../browser/refs.ts";
import { type CommandSuccess, jsonResponse } from "../ipc/result.ts";

// Bound retained state per tab and abandon expensive or unhelpful diffs.
const maxBytes = 256 * 1024;
const ratio = 0.7;

type Projection = {
	tabId: string;
	snapshotId: string;
	revision: number;
	scope: string;
	body: string | Record<string, unknown>[];
};

function textChanges(old: string, current: string) {
	const changes = diffLines(old, current, { maxEditLength: 256, timeout: 20 });
	if (!changes) return;
	const lines: string[] = [];
	let line = 1,
		start = true;
	for (const change of changes) {
		if (change.added || change.removed) {
			if (start) lines.push(`@@ ${line} @@`);
			start = false;
			for (const text of change.value.replace(/\n$/, "").split("\n"))
				lines.push((change.added ? "+ " : "- ") + text);
		} else start = true;
		if (!change.added) line += change.count;
	}
	return lines.join("\n");
}

export function projectDelta(
	previous: SnapshotBaseline | undefined,
	projection: Projection,
): { baseline?: SnapshotBaseline; reply?: CommandSuccess } {
	const { snapshotId, revision, scope, body } = projection;
	const text = typeof body === "string";
	const serialized = text ? body : JSON.stringify(body);
	const size = Buffer.byteLength(serialized);
	if (size + Buffer.byteLength(scope) > maxBytes) return {};
	const baseline = { id: snapshotId, scope, revision, body: serialized };
	const prior =
		previous && previous.revision === revision - 1 && previous.scope === scope
			? previous
			: undefined;
	const baseRevision = prior?.revision;
	if (text) {
		const patch = prior && textChanges(prior.body, body);
		const small =
			patch !== undefined &&
			(!patch || Buffer.byteLength(patch) < size * ratio);
		const kind = small ? (patch ? "delta" : "unchanged") : "full";
		const header = [
			kind,
			`r${revision}`,
			small ? `← r${baseRevision}` : "",
			snapshotId,
		]
			.filter(Boolean)
			.join(" ");
		return {
			baseline,
			reply: {
				ok: true,
				data: [header, small ? patch : body].filter(Boolean).join("\n"),
			},
		};
	}
	if (!prior) return { baseline };
	// Diff the wire representation. Optional properties with undefined values
	// are absent from both inputs, as they are for a JSON consumer.
	const patch =
		serialized === prior.body
			? []
			: diff(JSON.parse(prior.body), JSON.parse(serialized));
	if (patch.length && Buffer.byteLength(JSON.stringify(patch)) >= size * ratio)
		return { baseline };
	return {
		baseline,
		reply: jsonResponse({
			tabId: projection.tabId,
			snapshotId,
			revision,
			baseRevision,
			baseSnapshotId: prior.id,
			kind: patch.length ? "delta" : "unchanged",
			...(patch.length ? { patch } : {}),
		}),
	};
}
