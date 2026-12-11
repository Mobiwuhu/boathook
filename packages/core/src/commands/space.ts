import { CommandError } from "@boathook/plugin-sdk";
import type { ManagedTabs, TabSpace } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

export const spaceSubcommands = ["list", "new", "switch", "close"] as const;
export const spaceUsage = `boathook [--json] --session NAME space list      List Spaces and tab counts
boathook --session NAME space new <name>        Create a Space in the background
boathook --session NAME space switch <name>     Bring an existing Space to the front
boathook --session NAME space close <name>      Close a Space and its tabs

The default Space is reserved and is the target when only --session NAME is used.
To run commands in another Space, use --space NAME or --session SESSION:SPACE.`;

export async function handleSpace(
	tabs: ManagedTabs,
	{
		action,
		name,
	}: { action: (typeof spaceSubcommands)[number]; name?: string },
	{
		sessionName,
		space,
		json,
	}: { sessionName: string; space: TabSpace; json: boolean },
): Promise<Response> {
	if (action === "list") {
		if (name !== undefined)
			throw new CommandError("INVALID_ARGUMENTS", "space list 无需指定名称。");
		const spaces = tabs.listSpaces().map((group) => ({
			...group,
			target: `${sessionName}:${group.name}`,
		}));
		if (json) return jsonResponse(spaces);
		return {
			ok: true,
			data: spaces
				.map(
					({ target, active, tabCount }) =>
						`${active ? "*" : " "} ${target}   ${tabCount} ${tabCount === 1 ? "tab" : "tabs"}`,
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
		case "new": {
			await tabs.newSpace(name);
			const target = `${sessionName}:${name}`;
			return json
				? jsonResponse({ name, target })
				: { ok: true, data: `Created Space ${target}.` };
		}
		case "switch":
			await tabs.switchSpace(space);
			return { ok: true, data: `Switched to Space ${name}.` };
		case "close":
			await tabs.closeSpace(space);
			return { ok: true, data: `Closed Space ${name}.` };
	}
}
