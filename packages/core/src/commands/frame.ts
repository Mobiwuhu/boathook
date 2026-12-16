import type { Frame, Page } from "playwright";
import { clearRefs } from "../browser/refs.ts";
import { documentRoot, type TabState } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

export function listFrames(page: Page, tab: TabState, json = false): Response {
	const main = page.mainFrame();
	const active = tab.selectedFrame ?? main;
	const frames = page.frames().map((frame, index) => ({
		index,
		name: frame.name(),
		url: frame.url(),
		main: frame === main,
		selected: frame === active,
	}));
	if (json) return jsonResponse(frames);
	const lines = frames.map(
		({ index, main, selected, name, url }) =>
			`  ${index}.${main ? " [main]" : ""}${selected ? " [selected]" : ""} ${name || "(unnamed)"} (${url})`,
	);
	if (!frames.some((frame) => frame.selected))
		lines.unshift("Selected frame was detached. Use frame main to reset.");
	return { ok: true, data: lines.join("\n") };
}

export function prepareFrameTarget(target?: string, selector?: string) {
	if (target !== undefined && selector === undefined && target.trim())
		return { target };
	if (selector !== undefined && target === undefined && selector.trim())
		return { selector };
	throw new Error(
		"Specify exactly one frame index, name, URL substring or --selector CSS.",
	);
}

async function resolveFrame(
	page: Page,
	tab: TabState,
	selection: ReturnType<typeof prepareFrameTarget>,
): Promise<Frame> {
	if (selection.selector !== undefined) {
		const element = await documentRoot(page, tab)
			.locator(selection.selector)
			.elementHandle({ timeout: 5000 });
		if (!element) throw new Error("Frame element was not found.");
		try {
			const frame = await element.contentFrame();
			if (!frame)
				throw new Error("Selector must identify an iframe or frame element.");
			return frame;
		} finally {
			await element.dispose();
		}
	}
	const { target } = selection;
	const frames = page.frames();
	const named = frames.filter((f) => f.name() === target);
	const matches = /^\d+$/.test(target)
		? [frames[Number(target)]]
		: named.length
			? named
			: frames.filter((f) => f.url().includes(target));
	if (matches.length > 1)
		throw new Error(
			`Ambiguous frame: ${target}. Use frame list and choose an index.`,
		);
	const frame = matches[0];
	if (!frame)
		throw new Error(
			`Frame not found: ${target}. Use frame list to see available frames.`,
		);
	return frame;
}

export async function selectFrame(
	page: Page,
	tab: TabState,
	selection?: ReturnType<typeof prepareFrameTarget>,
): Promise<Response> {
	try {
		const main = page.mainFrame();
		const frame = selection ? await resolveFrame(page, tab, selection) : main;
		const index = page.frames().indexOf(frame);
		if (index < 0 || frame.isDetached())
			throw new Error(
				"Frame detached during selection. Use frame list to retry.",
			);
		if ((tab.selectedFrame ?? main) !== frame) {
			tab.selectedFrame = frame === main ? undefined : frame;
			clearRefs(tab.identity.refs);
			tab.identity.snapshotId = undefined;
		}
		return {
			ok: true,
			data:
				frame === main
					? `Switched to main frame: ${frame.url()}`
					: `Switched to frame ${index}: ${frame.name() || "(unnamed)"} (${frame.url()})`,
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
