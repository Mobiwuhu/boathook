import { CommandError } from "@boathook/plugin-sdk";
import type { ManagedTabs } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export const spaceSubcommands = ["list", "new", "switch", "close"] as const;
export const spaceUsage = `boathook [--json] --session NAME space list      List Spaces and tab counts
boathook --session NAME space new <name>        Create and open a Space
boathook --session NAME space switch <name>     Switch to an existing Space
boathook --session NAME space close <name>      Close a Space and its tabs

The default Space is reserved and always available.`;

export async function handleSpace(
	tabs: ManagedTabs,
	{
		action,
		name,
	}: { action: (typeof spaceSubcommands)[number]; name?: string },
	json: boolean,
): Promise<Response> {
	if (action === "list") {
		if (name !== undefined)
			throw new CommandError("INVALID_ARGUMENTS", "space list 无需指定名称。");
		const spaces = tabs.listSpaces();
		if (json) return jsonResponse(spaces);
		return {
			ok: true,
			data: spaces
				.map(
					({ name, active, tabCount }) =>
						`${active ? "*" : " "} ${name}   ${tabCount} ${tabCount === 1 ? "tab" : "tabs"}`,
				)
				.join("\n"),
		};
	}
	if (name === undefined)
		throw new CommandError(
			"INVALID_ARGUMENTS",
			`space ${action} 需要指定名称。`,
		);
	switch (action) {
		case "new":
			await tabs.newSpace(name);
			return { ok: true, data: `Created Space ${name}.` };
		case "switch":
			await tabs.switchSpace(name);
			return { ok: true, data: `Switched to Space ${name}.` };
		case "close":
			await tabs.closeSpace(name);
			return { ok: true, data: `Closed Space ${name}.` };
	}
}
