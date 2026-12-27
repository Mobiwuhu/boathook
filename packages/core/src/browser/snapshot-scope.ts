import { t } from "@boathook/i18n";
import type { Locator } from "playwright";
import { driverOptions } from "./driver.ts";
import { singleElement } from "./refs.ts";
import type { DocumentRoot } from "./tabs.ts";

const MODALS =
	/* i18n-technical: CSS selector */ 'dialog:modal, [aria-modal="true"]:is(dialog, [role="dialog"], [role="alertdialog"])';

async function modalDialog(root: DocumentRoot) {
	// Locator queries cross open shadow roots. Rule out a modal using the
	// native selector only if we can also rule out any shadow subtrees.
	const needsLocator = await root.evaluate(
		(selector) => {
			if (document.querySelector(selector)) return true;
			for (const element of document.querySelectorAll("*"))
				if (element.shadowRoot) return true;
			return false;
		},
		MODALS,
		{ isolatedContext: true },
	);
	if (!needsLocator) return;
	const modals = root.locator(MODALS);
	const top = await modals.evaluateAll((elements) => {
		const visible = elements.flatMap((element, index) => {
			const view = element.ownerDocument.defaultView;
			if (!view || (element instanceof HTMLDialogElement && !element.open))
				return [];
			const rect = element.getBoundingClientRect();
			if (
				rect.width <= 0 ||
				rect.height <= 0 ||
				rect.right <= 0 ||
				rect.bottom <= 0 ||
				rect.left >= view.innerWidth ||
				rect.top >= view.innerHeight
			)
				return [];
			let z = 0;
			for (let current: Element | null = element; current; ) {
				const style = view.getComputedStyle(current);
				if (
					style.display === "none" ||
					style.visibility !== "visible" ||
					Number(style.opacity) === 0 ||
					current.hasAttribute("inert")
				)
					return [];
				z = Math.max(z, Number(style.zIndex) || 0);
				const tree = current.getRootNode();
				current =
					current.parentElement ??
					(tree instanceof ShadowRoot ? tree.host : null);
			}
			return [{ element, index, z, native: element.matches(":modal") }];
		});
		const composedContains = (parent: Element, child: Element | null) => {
			while (child) {
				if (child === parent) return true;
				const tree = child.getRootNode();
				child =
					child.parentElement ??
					(tree instanceof ShadowRoot ? tree.host : null);
			}
			return false;
		};
		visible.sort((a, b) => {
			if (a.native !== b.native) return Number(b.native) - Number(a.native);
			if (composedContains(a.element, b.element)) return 1;
			if (composedContains(b.element, a.element)) return -1;
			const left = a.element.getBoundingClientRect();
			const right = b.element.getBoundingClientRect();
			const x = Math.max(left.left, right.left, 0);
			const y = Math.max(left.top, right.top, 0);
			if (
				x < Math.min(left.right, right.right) &&
				y < Math.min(left.bottom, right.bottom)
			) {
				for (const hit of a.element.ownerDocument.elementsFromPoint(
					x + 1,
					y + 1,
				)) {
					if (composedContains(a.element, hit)) return -1;
					if (composedContains(b.element, hit)) return 1;
				}
			}
			return b.z - a.z || b.index - a.index;
		});
		return visible[0]?.index ?? -1;
	});
	return top < 0 ? undefined : modals.nth(top);
}

export async function snapshotScope(
	root: DocumentRoot,
	selector: string | undefined,
): Promise<{ source: Locator; blocked: boolean; modal: boolean }> {
	// Resolve both independent reads before the driver can replace any refs.
	const [dialog, source] = await Promise.all([
		modalDialog(root),
		selector ? singleElement(root, `css=${selector}`) : undefined,
	]);
	if (!source)
		return {
			source: dialog ?? root.locator("body"),
			blocked: false,
			modal: !!dialog,
		};

	if (!dialog) return { source, blocked: false, modal: false };
	const handle = await dialog.elementHandle(driverOptions());
	if (!handle)
		throw new Error(
			t("browser.snapshotScope.modalChangedDuringSnapshotRunSnapshot"),
		);
	try {
		const inside = await source.evaluate(
			(element, ancestor) => {
				for (let current: Element | null = element; current; ) {
					if (current === ancestor) return true;
					const tree = current.getRootNode();
					current =
						current.parentElement ??
						(tree instanceof ShadowRoot ? tree.host : null);
				}
				return false;
			},
			handle,
			driverOptions(),
		);
		return { source, blocked: !inside, modal: true };
	} finally {
		await handle.dispose();
	}
}
