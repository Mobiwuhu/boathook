import type { Frame, Page } from "playwright";
import type { TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export function getActiveFrame(page: Page, tabState: TabState): Frame {
	if (tabState.selectedFrameIndex != null) {
		const frame = page.frames()[tabState.selectedFrameIndex];
		if (frame) return frame;
		// Frame index out of range — fall back to main
		tabState.selectedFrameIndex = undefined;
	}
	return page.mainFrame();
}

export async function handleFrame(
	page: Page,
	args: string[],
	tabState: TabState,
	json = false,
): Promise<Response> {
	const subcommand = args[0];

	if (!subcommand) {
		return {
			ok: false,
			error: "Usage: boathook --session NAME frame <list|switch|main>",
		};
	}

	switch (subcommand) {
		case "list": {
			const frames = page.frames();
			if (json)
				return jsonResponse(
					frames.map((frame, index) => ({
						index,
						name: frame.name(),
						url: frame.url(),
						main: frame === page.mainFrame(),
						selected: tabState.selectedFrameIndex === index,
					})),
				);
			const lines: string[] = [];
			for (const [i, frame] of frames.entries()) {
				const isMain = frame === page.mainFrame();
				const isSelected = tabState.selectedFrameIndex === i;
				const name = frame.name() || "(unnamed)";
				const url = frame.url();
				const markers = [isMain ? "[main]" : "", isSelected ? "[selected]" : ""]
					.filter(Boolean)
					.join(" ");
				const suffix = markers ? ` ${markers}` : "";
				lines.push(`  ${i}.${suffix} ${name} (${url})`);
			}
			return { ok: true, data: lines.join("\n") || "No frames." };
		}
		case "switch": {
			const target = args[1];
			if (!target) {
				return {
					ok: false,
					error:
						"Usage: boathook --session NAME frame switch <index|name|url-substring>",
				};
			}

			const frames = page.frames();

			// Try as index first
			const index = Number.parseInt(target, 10);
			const frame = frames[index];
			if (frame) {
				tabState.selectedFrameIndex = index;
				return {
					ok: true,
					data: `Switched to frame ${index}: ${frame.name() || "(unnamed)"} (${frame.url()})`,
				};
			}

			// Try by name
			const byName = frames.find((f) => f.name() === target);
			if (byName) {
				const idx = frames.indexOf(byName);
				tabState.selectedFrameIndex = idx;
				return {
					ok: true,
					data: `Switched to frame ${idx}: ${byName.name()} (${byName.url()})`,
				};
			}

			// Try by URL substring
			const byUrl = frames.find((f) => f.url().includes(target));
			if (byUrl) {
				const idx = frames.indexOf(byUrl);
				tabState.selectedFrameIndex = idx;
				return {
					ok: true,
					data: `Switched to frame ${idx}: ${byUrl.name() || "(unnamed)"} (${byUrl.url()})`,
				};
			}

			return {
				ok: false,
				error: `Frame not found: ${target}. Use 'boathook --session NAME frame list' to see available frames.`,
			};
		}
		case "main": {
			tabState.selectedFrameIndex = undefined;
			const mainFrame = page.mainFrame();
			return {
				ok: true,
				data: `Switched to main frame: ${mainFrame.url()}`,
			};
		}
		default:
			return {
				ok: false,
				error: `Unknown frame subcommand: ${subcommand}. Use list, switch, or main.`,
			};
	}
}
