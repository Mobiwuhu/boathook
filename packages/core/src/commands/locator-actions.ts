import type { Locator } from "playwright";
import type { DocumentRoot } from "../browser/tabs.ts";
import type { Response } from "../ipc/result.ts";
import { handleSnapshot } from "./snapshot.ts";

async function findNearestMatch(
	page: DocumentRoot,
	locator: ReturnType<DocumentRoot["getByRole"]>,
	nearText: string,
): Promise<ReturnType<DocumentRoot["getByRole"]>> {
	const anchorLocator = page.getByText(nearText, { exact: false });
	if ((await anchorLocator.count()) === 0) {
		throw new Error(`Near text not found: '${nearText}'`);
	}
	const anchorBox = await anchorLocator.first().boundingBox();
	if (!anchorBox) {
		throw new Error(`Near text not visible: '${nearText}'`);
	}
	const anchorCentre = {
		x: anchorBox.x + anchorBox.width / 2,
		y: anchorBox.y + anchorBox.height / 2,
	};

	const count = await locator.count();
	let bestIndex = 0;
	let bestDist = Number.POSITIVE_INFINITY;
	let foundAny = false;

	for (let i = 0; i < count; i++) {
		const box = await locator.nth(i).boundingBox();
		if (!box) continue;
		foundAny = true;
		const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
		const dist = Math.hypot(
			centre.x - anchorCentre.x,
			centre.y - anchorCentre.y,
		);
		if (dist < bestDist) {
			bestDist = dist;
			bestIndex = i;
		}
	}

	if (!foundAny) {
		throw new Error(`No visible elements found near '${nearText}'`);
	}

	return locator.nth(bestIndex);
}

type Action = "click" | "fill" | "select";
const roles = {
	click: ["button", "link", "menuitem", "tab"],
	fill: ["textbox", "searchbox", "combobox", "spinbutton"],
	select: ["combobox", "listbox"],
} as const;

async function locateNamed(
	page: DocumentRoot,
	action: Action,
	name: string,
): Promise<Locator> {
	for (const role of roles[action]) {
		const locator = page.getByRole(role, { name });
		if (await locator.count()) return locator;
	}
	if (action !== "click") {
		const label = page.getByLabel(name);
		if (await label.count()) return label;
		const placeholder = page.getByPlaceholder(name);
		if (await placeholder.count()) return placeholder;
	}
	throw new Error(`Element not found: '${name}'`);
}

export function locatorAction(
	page: DocumentRoot,
	action: Action,
	args: string[],
): Promise<Response> | undefined {
	const [kind, target, ...operands] = args;
	if (kind !== "--name" && kind !== "--selector") return;
	return (async () => {
		try {
			if (!target) throw new Error("Provide a name or selector.");
			const locator =
				kind === "--name"
					? await locateNamed(page, action, target)
					: page.locator(target);
			let index = 0;
			if (operands[0] === "--index") {
				operands.shift();
				const raw = operands.shift();
				if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
					throw new Error("--index requires a zero-based integer.");
				index = Number(raw);
			}
			let match = locator.nth(index);
			if (action === "click") {
				if (operands[0] === "--near") {
					operands.shift();
					const text = operands.shift();
					if (!text || args[2] === "--index")
						throw new Error("Choose --index or --near TEXT.");
					match = await findNearestMatch(page, locator, text);
				}
				const autoSnapshot = operands[0] === "--auto-snapshot";
				if (operands.length !== Number(autoSnapshot))
					throw new Error("Unexpected click arguments.");
				await match.click({ timeout: 5_000 });
				const data = `Clicked ${target}`;
				if (autoSnapshot) {
					const snapshot = await handleSnapshot(page);
					if (snapshot.ok)
						return { ok: true, data: `${data}\n\n${snapshot.data}` };
				}
				return { ok: true, data };
			}
			if (operands[0] === "--") operands.shift();
			if (!operands.length) throw new Error(`Provide a value for ${action}.`);
			const value = operands.join(" ");
			if (action === "fill") await match.fill(value, { timeout: 5_000 });
			else await match.selectOption(value, { timeout: 5_000 });
			return {
				ok: true,
				data: (action === "fill" ? "Filled " : "Selected ") + target,
			};
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	})();
}
