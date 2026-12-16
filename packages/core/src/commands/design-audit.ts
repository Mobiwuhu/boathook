import { readFileSync } from "node:fs";
import { z } from "incur";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";
import { browserTimeout } from "../runtime/timeout.ts";
import { singleElement } from "./dom-read.ts";

type DesignAuditResult = {
	url: string;
	colors: {
		value: string;
		count: number;
		matchedToken?: string;
		distance?: number;
	}[];
	fonts: { value: string; count: number; matchedToken?: string }[];
	fontSizes: { value: string; count: number; matchedToken?: string }[];
	unmatchedColors: number;
	unmatchedFonts: number;
	deadTokens: string[];
};

const tokenGroup = z.record(z.string(), z.string());
const tokenSchema = z.object({
	colors: tokenGroup.optional(),
	fonts: tokenGroup.optional(),
	fontSize: tokenGroup.optional(),
});

export function prepareDesignAudit(options: {
	tokens?: string;
	extract?: boolean;
	check?: string;
	selector?: string;
}) {
	if ((options.tokens !== undefined) === !!options.extract)
		throw new Error("Choose --tokens or --extract.");
	const checks = options.check?.split(",").map((value) => value.trim()) ?? [
		"colors",
		"fonts",
	];
	if (checks.some((value) => value !== "colors" && value !== "fonts"))
		throw new Error("Choose design categories from colors,fonts.");
	const tokens =
		options.tokens === undefined
			? undefined
			: tokenSchema.parse(JSON.parse(readFileSync(options.tokens, "utf-8")));
	return {
		selector: options.selector ?? "body",
		tokens,
		includeColors: checks.includes("colors"),
		includeFonts: checks.includes("fonts"),
	};
}

export async function handleDesignAudit(
	page: DocumentRoot,
	{
		selector,
		tokens,
		includeColors,
		includeFonts,
	}: ReturnType<typeof prepareDesignAudit>,
	options?: { json?: boolean; deadline?: number },
): Promise<Response> {
	const jsonOutput = options?.json ?? false;
	const locator = await singleElement(page, selector);
	try {
		const styles = await locator.evaluate(
			(root, { includeColors, includeFonts }) => {
				const colorMap = new Map<string, number>();
				const fontMap = new Map<string, number>();
				const sizeMap = new Map<string, number>();

				const elements = [root, ...root.querySelectorAll("*")];
				for (const el of elements) {
					const computed = getComputedStyle(el);

					// Colors
					for (const prop of includeColors
						? ["color", "background-color", "border-color"]
						: []) {
						const val = computed.getPropertyValue(prop);
						if (val && val !== "rgba(0, 0, 0, 0)" && val !== "transparent") {
							colorMap.set(val, (colorMap.get(val) ?? 0) + 1);
						}
					}

					// Fonts
					const fontFamily = includeFonts ? computed.fontFamily : "";
					if (fontFamily) {
						const primary = fontFamily
							.split(",", 1)[0]
							?.trim()
							.replace(/['"]/g, "");
						if (primary !== undefined)
							fontMap.set(primary, (fontMap.get(primary) ?? 0) + 1);
					}

					// Font sizes
					const fontSize = includeFonts ? computed.fontSize : "";
					if (fontSize) {
						sizeMap.set(fontSize, (sizeMap.get(fontSize) ?? 0) + 1);
					}
				}

				return {
					colors: [...colorMap.entries()]
						.map(([value, count]) => ({ value, count }))
						.sort((a, b) => b.count - a.count)
						.slice(0, 30),
					fonts: [...fontMap.entries()]
						.map(([value, count]) => ({ value, count }))
						.sort((a, b) => b.count - a.count),
					fontSizes: [...sizeMap.entries()]
						.map(([value, count]) => ({ value, count }))
						.sort((a, b) => b.count - a.count),
				};
			},
			{ includeColors, includeFonts },
			{ timeout: browserTimeout(options?.deadline) },
		);

		if (!tokens) {
			if (jsonOutput) {
				return jsonResponse({
					...(includeColors && { colors: styles.colors }),
					...(includeFonts && {
						fonts: styles.fonts,
						fontSizes: styles.fontSizes,
					}),
				});
			}
			const lines = ["Extracted Styles:"];
			if (includeColors) lines.push("\nColors:");
			for (const c of styles.colors) {
				lines.push(`  ${c.value} (${c.count} uses)`);
			}
			if (includeFonts) lines.push("\nFonts:");
			for (const f of styles.fonts) {
				lines.push(`  ${f.value} (${f.count} uses)`);
			}
			if (includeFonts) lines.push("\nFont Sizes:");
			for (const s of styles.fontSizes) {
				lines.push(`  ${s.value} (${s.count} uses)`);
			}
			return { ok: true, data: lines.join("\n") };
		}

		const tokenColors = includeColors ? (tokens.colors ?? {}) : {};
		const tokenFonts = includeFonts ? (tokens.fonts ?? {}) : {};
		const tokenFontSizes = includeFonts ? (tokens.fontSize ?? {}) : {};

		// Compare colors
		const usedTokenColors = new Set<string>();
		const colorResults = styles.colors.map((c) => {
			const hex = rgbToHex(c.value);
			for (const [name, tokenHex] of Object.entries(tokenColors)) {
				if (
					hex.toLowerCase() === tokenHex.toLowerCase() ||
					c.value === tokenHex
				) {
					usedTokenColors.add(name);
					return { ...c, matchedToken: name, distance: 0 };
				}
			}
			return { ...c, matchedToken: undefined, distance: undefined };
		});

		// Compare fonts
		const usedTokenFonts = new Set<string>();
		const fontResults = styles.fonts.map((f) => {
			for (const [name, tokenFont] of Object.entries(tokenFonts)) {
				const primary = tokenFont.split(",", 1)[0]?.trim().replace(/['"]/g, "");
				if (f.value.toLowerCase() === primary?.toLowerCase()) {
					usedTokenFonts.add(name);
					return { ...f, matchedToken: name };
				}
			}
			return { ...f, matchedToken: undefined };
		});

		// Compare font sizes
		const sizeResults = styles.fontSizes.map((s) => {
			for (const [name, tokenSize] of Object.entries(tokenFontSizes)) {
				if (s.value === tokenSize) {
					return { ...s, matchedToken: name };
				}
			}
			return { ...s, matchedToken: undefined };
		});

		// Dead tokens
		const deadColors = Object.keys(tokenColors).filter(
			(k) => !usedTokenColors.has(k),
		);
		const deadFonts = Object.keys(tokenFonts).filter(
			(k) => !usedTokenFonts.has(k),
		);

		const result: DesignAuditResult = {
			url: page.url(),
			colors: colorResults,
			fonts: fontResults,
			fontSizes: sizeResults,
			unmatchedColors: colorResults.filter((c) => !c.matchedToken).length,
			unmatchedFonts: fontResults.filter((f) => !f.matchedToken).length,
			deadTokens: [...deadColors, ...deadFonts],
		};

		if (jsonOutput) {
			const {
				colors,
				fonts,
				fontSizes,
				unmatchedColors,
				unmatchedFonts,
				...details
			} = result;
			return jsonResponse({
				...details,
				...(includeColors && { colors, unmatchedColors }),
				...(includeFonts && { fonts, fontSizes, unmatchedFonts }),
			});
		}

		return {
			ok: true,
			data: formatDesignReport(result, includeColors, includeFonts),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: `Design audit failed: ${message}`,
		};
	}
}

function formatDesignReport(
	result: DesignAuditResult,
	includeColors: boolean,
	includeFonts: boolean,
): string {
	const lines: string[] = [];
	lines.push(`Design Token Audit: ${result.url}`);
	lines.push("=".repeat(50));
	lines.push("");

	if (includeColors) lines.push("Colors");
	for (const c of result.colors.slice(0, 15)) {
		if (c.matchedToken) {
			lines.push(`  [PASS] ${c.value} → "${c.matchedToken}" (${c.count} uses)`);
		} else {
			lines.push(`  [WARN] ${c.value} — not in tokens (${c.count} uses)`);
		}
	}
	lines.push("");

	if (includeFonts) lines.push("Fonts");
	for (const f of result.fonts) {
		if (f.matchedToken) {
			lines.push(`  [PASS] ${f.value} → "${f.matchedToken}" (${f.count} uses)`);
		} else {
			lines.push(`  [WARN] ${f.value} — not in tokens (${f.count} uses)`);
		}
	}
	lines.push("");

	if (includeFonts) lines.push("Font Sizes");
	for (const s of result.fontSizes.slice(0, 10)) {
		if (s.matchedToken) {
			lines.push(`  [PASS] ${s.value} → "${s.matchedToken}" (${s.count} uses)`);
		} else {
			lines.push(`  [WARN] ${s.value} — off scale (${s.count} uses)`);
		}
	}
	lines.push("");

	if (result.deadTokens.length > 0) {
		lines.push(`Dead tokens (unused): ${result.deadTokens.join(", ")}`);
		lines.push("");
	}

	const summary = [
		includeColors && `${result.unmatchedColors} unmatched color(s)`,
		includeFonts && `${result.unmatchedFonts} unmatched font(s)`,
		`${result.deadTokens.length} dead token(s)`,
	].filter(Boolean);
	lines.push(`Summary: ${summary.join(", ")}`);
	return lines.join("\n");
}

function rgbToHex(rgb: string): string {
	const [, red, green, blue] =
		rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/) ?? [];
	if (!red || !green || !blue) return rgb;
	const r = Number.parseInt(red, 10);
	const g = Number.parseInt(green, 10);
	const b = Number.parseInt(blue, 10);
	return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}
