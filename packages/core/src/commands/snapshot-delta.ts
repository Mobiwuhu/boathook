import { diffLines } from "diff";
import { diff } from "just-diff";
import type { SnapshotBaseline } from "../browser/refs.ts";
import { type CommandSuccess, jsonResponse } from "../ipc/result.ts";

// Bound retained state per tab and abandon expensive or unhelpful diffs.
const maxBytes = 256 * 1024;
const ratio = 0.7;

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

export function snapshotBaseline(
	id: string,
	revision: number,
	scope: string,
	body: string | Record<string, unknown>[],
): SnapshotBaseline | undefined {
	const serialized = typeof body === "string" ? body : JSON.stringify(body);
	if (Buffer.byteLength(serialized) + Buffer.byteLength(scope) > maxBytes)
		return;
	return { id, revision, scope, body: serialized };
}

// The caller owns full output, including snapshots too large to retain.
export function deltaReply(
	previous: SnapshotBaseline,
	current: SnapshotBaseline,
	tabId: string,
	json: boolean,
): CommandSuccess | undefined {
	const { id: snapshotId, revision, body } = current;
	if (previous.revision !== revision - 1 || previous.scope !== current.scope)
		return;
	const limit = Buffer.byteLength(body) * ratio;
	if (!json) {
		const patch = textChanges(previous.body, body);
		if (patch === undefined || (patch && Buffer.byteLength(patch) >= limit))
			return;
		const kind = patch ? "delta" : "unchanged";
		const header = `${kind} r${revision} ← r${previous.revision} ${snapshotId}`;
		return { ok: true, data: patch ? `${header}\n${patch}` : header };
	}
	// Compare exactly what JSON readers received, including omitted fields.
	const patch =
		body === previous.body
			? []
			: diff(JSON.parse(previous.body), JSON.parse(body));
	if (patch.length && Buffer.byteLength(JSON.stringify(patch)) >= limit) return;
	return jsonResponse({
		tabId,
		snapshotId,
		revision,
		baseRevision: previous.revision,
		baseSnapshotId: previous.id,
		...(patch.length ? { kind: "delta", patch } : { kind: "unchanged" }),
	});
}
