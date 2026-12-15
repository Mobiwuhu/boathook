import type { DocumentRoot } from "../browser/tabs.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

const OUTPUT_LIMIT = 50_000;
const SCAN_LIMIT = 250_000;
const NODE_LIMIT = 50_000;

type Block = { level?: number; text: string };

function readDocument({
	scanLimit,
	nodeLimit,
}: {
	scanLimit: number;
	nodeLimit: number;
}) {
	const excluded = new Set([
		"ASIDE",
		"BUTTON",
		"DIALOG",
		"FOOTER",
		"FORM",
		"IFRAME",
		"INPUT",
		"NAV",
		"NOSCRIPT",
		"SCRIPT",
		"SELECT",
		"STYLE",
		"SVG",
		"TEMPLATE",
		"TEXTAREA",
	]);
	const nonContentRoles = new Set([
		"banner",
		"complementary",
		"contentinfo",
		"navigation",
		"search",
	]);
	const visible = (element: Element) =>
		!element.hasAttribute("hidden") &&
		element.getAttribute("aria-hidden") !== "true" &&
		!element.closest("[hidden],[aria-hidden=true]") &&
		element.getClientRects().length > 0 &&
		getComputedStyle(element).visibility === "visible";
	const choose = (selector: string) =>
		Array.from(document.querySelectorAll(selector)).find(visible);
	const root = choose("main,[role=main]") ?? choose("article") ?? document.body;
	const blocks: Block[] = [];
	let visited = 0;
	let remaining = scanLimit;
	let interrupted = false;
	let parts: string[] = [];
	let level: number | undefined;

	function flush() {
		const text = parts.join("").replace(/\s+/g, " ").trim();
		if (text) blocks.push({ level, text });
		parts = [];
	}

	function scan(node: Node, depth: number) {
		if (++visited > nodeLimit || remaining <= 0 || depth > 256) {
			interrupted = true;
			return;
		}
		if (node.nodeType === Node.TEXT_NODE) {
			const text = node.nodeValue ?? "";
			const portion = text.slice(0, remaining);
			parts.push(portion);
			remaining -= portion.length;
			if (portion.length < text.length) interrupted = true;
			return;
		}
		if (
			!(node instanceof Element) ||
			excluded.has(node.tagName.toUpperCase()) ||
			(node.tagName === "HEADER" &&
				(node.parentElement === document.body ||
					node.getAttribute("role") === "banner")) ||
			nonContentRoles.has(node.getAttribute("role") ?? "") ||
			node.hasAttribute("hidden") ||
			node.getAttribute("aria-hidden") === "true"
		)
			return;
		const style = getComputedStyle(node);
		if (
			style.display === "none" ||
			style.visibility !== "visible" ||
			style.opacity === "0" ||
			style.contentVisibility === "hidden"
		)
			return;
		if (node.tagName === "BR") {
			parts.push(" ");
			return;
		}
		const heading = /^H[1-6]$/.test(node.tagName)
			? Number(node.tagName[1])
			: undefined;
		const boundary =
			level === undefined &&
			(heading !== undefined ||
				[
					"block",
					"list-item",
					"table-row",
					"flex",
					"grid",
					"flow-root",
				].includes(style.display));
		if (boundary) flush();
		const parentLevel = level;
		level ??= heading;
		for (const child of node.childNodes) {
			if (remaining <= 0 || visited > nodeLimit) {
				interrupted = true;
				break;
			}
			if (
				node instanceof HTMLDetailsElement &&
				!node.open &&
				!(child instanceof HTMLElement && child.tagName === "SUMMARY")
			)
				continue;
			scan(child, depth + 1);
		}
		if (boundary) flush();
		level = parentLevel;
	}

	if (root) scan(root, 0);
	flush();
	return { url: document.URL, title: document.title, blocks, interrupted };
}

function matchingBlocks(blocks: Block[], filter?: string) {
	if (filter === undefined) return blocks;
	const query = filter.toLowerCase();
	const selected = new Set<Block>();
	const headings: Block[] = [];
	for (const block of blocks) {
		if (block.level !== undefined) {
			while ((headings.at(-1)?.level ?? 0) >= block.level) headings.pop();
			headings.push(block);
		}
		if (block.text.toLowerCase().includes(query)) {
			selected.add(block);
			for (const heading of headings) selected.add(heading);
		}
	}
	return blocks.filter((block) => selected.has(block));
}

export async function handleRead(
	page: DocumentRoot,
	{ outline, filter }: { outline?: boolean; filter?: string },
	json?: boolean,
): Promise<Response> {
	const { url, title, blocks, interrupted } = await page.evaluate(
		readDocument,
		{ scanLimit: SCAN_LIMIT, nodeLimit: NODE_LIMIT },
	);
	const matching = matchingBlocks(blocks, filter);
	const lines = outline
		? matching.flatMap(({ level, text }) =>
				level ? [`${"#".repeat(level)} ${text}`] : [],
			)
		: matching.map(({ text }) => text);
	const result = lines.join(outline ? "\n" : "\n\n");
	const content = result.slice(0, OUTPUT_LIMIT).toWellFormed();
	const truncated = interrupted || result.length > OUTPUT_LIMIT;
	if (json)
		return jsonResponse({
			url,
			title,
			content,
			truncated,
			limit: OUTPUT_LIMIT,
		});
	if (truncated)
		return {
			ok: true,
			data:
				content +
				"\n\n" +
				"[Content shortened. Output limit: 50000 UTF-16 code units.]",
		};
	return { ok: true, data: content };
}
