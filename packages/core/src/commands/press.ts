import { t } from "@boathook/i18n";
import type { Page } from "playwright";
import { inputModifier } from "../browser/input-holds.ts";
import { jsonResponse, type Response } from "../ipc/result.ts";

type PressKeyboard = Pick<Page["keyboard"], "press" | "up">;

function chordKeys(chord: string): string[] {
	const keys: string[] = [];
	// Playwright treats + as a literal key when it starts a token (Shift++).
	let token = "";
	for (const char of chord) {
		if (char === "+" && token) {
			keys.push(token);
			token = "";
		} else {
			token += char;
		}
	}
	keys.push(token);
	return keys;
}

export function releasedModifiers(
	keys: readonly string[],
): ReadonlySet<string> {
	const modifiers = new Set<string>();
	for (const key of keys.flatMap(chordKeys)) {
		const modifier = inputModifier(key);
		if (modifier) modifiers.add(modifier);
	}
	return modifiers;
}

async function pressKey(keyboard: PressKeyboard, chord: string) {
	try {
		await keyboard.press(chord);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		const keys = chordKeys(chord);
		// Playwright has dispatched every key before the one it failed to resolve.
		const driverMessage = error.message.replace(/^keyboard.press: /, "");
		const rejected = keys.findIndex(
			(key) => driverMessage === `Unknown key: "${key}"`,
		);
		if (rejected <= 0) throw error;
		const failures: string[] = [];
		for (const key of keys.slice(0, rejected).reverse()) {
			try {
				await keyboard.up(key);
			} catch (cleanupError) {
				const message =
					cleanupError instanceof Error
						? cleanupError.message
						: String(cleanupError);
				failures.push(t("commands.press.couldNotRelease", { key, message }));
			}
		}
		if (failures.length)
			throw new Error([error.message, ...failures].join("\n"));
		throw error;
	}
}

export async function handlePress(
	keyboard: PressKeyboard,
	keys: readonly string[],
	request: { readonly json?: boolean } = {},
): Promise<Response> {
	if (keys.length === 0) {
		return {
			ok: false,
			error: t("commands.press.usageSessionNamePressKeyKey"),
		};
	}

	try {
		for (const key of keys) {
			await pressKey(keyboard, key);
		}

		if (request.json) return jsonResponse({ pressed: keys });
		const result = `Pressed ${keys.join(", ")}`;
		return { ok: true, data: result };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: message };
	}
}
