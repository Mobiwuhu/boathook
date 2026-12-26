import { t } from "@boathook/i18n";
import type { Frame, Page } from "playwright";
import { driverOptions } from "../browser/driver.ts";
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
		lines.unshift(t("commands.frame.selectedFrameWasDetachedUseFrame"));
	return { ok: true, data: lines.join("\n") };
}

export function prepareFrameTarget(target?: string, selector?: string) {
	if (target !== undefined && selector === undefined && target.trim())
		return { target };
	if (selector !== undefined && target === undefined && selector.trim())
		return { selector };
	throw new Error(t("commands.frame.specifyExactlyOneFrameIndexName"));
}

async function resolveFrame(
	page: Page,
	tab: TabState,
	selection: ReturnType<typeof prepareFrameTarget>,
): Promise<Frame> {
	if (selection.selector !== undefined) {
		const element = await documentRoot(page, tab)
			.locator(selection.selector)
			.elementHandle(driverOptions());
		if (!element) throw new Error(t("commands.frame.frameElementWasNotFound"));
		try {
			const frame = await element.contentFrame();
			if (!frame)
				throw new Error(t("commands.frame.selectorMustIdentifyAnIframeOr"));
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
			t("commands.frame.ambiguousFrameUseFrameListAnd", { target }),
		);
	const frame = matches[0];
	if (!frame)
		throw new Error(t("commands.frame.frameNotFoundUseFrameList", { target }));
	return frame;
}

export async function selectFrame(
	page: Page,
	tab: TabState,
	selection?: ReturnType<typeof prepareFrameTarget>,
	json = false,
): Promise<Response> {
	try {
		const main = page.mainFrame();
		const frame = selection ? await resolveFrame(page, tab, selection) : main;
		const index = page.frames().indexOf(frame);
		if (index < 0 || frame.isDetached())
			throw new Error(t("commands.frame.frameDetachedDuringSelectionUseFrame"));
		if ((tab.selectedFrame ?? main) !== frame) {
			tab.selectedFrame = frame === main ? undefined : frame;
			clearRefs(tab.identity.refs);
		}
		if (json)
			return jsonResponse({
				index,
				name: frame.name(),
				url: frame.url(),
				main: frame === main,
				selected: true,
			});
		return {
			ok: true,
			data:
				frame === main
					? t("commands.frame.switchedMainFrame", { url: frame.url() })
					: t("commands.frame.switchedFrame", {
							index,
							name: frame.name() || "(unnamed)",
							url: frame.url(),
						}),
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
