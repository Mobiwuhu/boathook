import { refLocator, resolveRef } from "../browser/refs.ts";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { readFields } from "./dom-read.ts";

export async function handleAttr(
	page: DocumentRoot,
	args: string[],
): Promise<Response> {
	const ref = args[0];
	if (args.length !== 1 || !ref || !ref.startsWith("@")) {
		return {
			ok: false,
			error:
				"Usage: boathook --session NAME attr <@ref> — ref must start with @",
		};
	}

	const resolved = resolveRef(ref);
	if ("error" in resolved) {
		return { ok: false, error: resolved.error };
	}

	try {
		const locator = refLocator(page, resolved);

		const [attrs] = await readFields(locator, { kind: "attributes" });
		if (!attrs)
			return {
				ok: false,
				error: "The original node is gone. Run snapshot again.",
			};
		return { ok: true, data: attrs.value || `${ref} has no attributes` };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
