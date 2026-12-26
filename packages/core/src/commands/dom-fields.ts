import type { Locator } from "playwright";
import type { AccessibilityNode } from "../browser/refs.ts";

type Field =
	| { kind: "value" }
	| { kind: "attribute"; name: string }
	| { kind: "attributes" };

type FieldResult = {
	value?: string | null;
	redacted?: true;
	attributes?: (readonly [string, string | null])[];
} | null;
type Details = Pick<AccessibilityNode, "hint" | "url" | "expanded" | "value">;
type DetailRequest = {
	hint: boolean;
	url: boolean;
	expanded: boolean;
	value: boolean;
};

type Source = Element[] | { doc: Document };
type DetailQuery =
	| { single: DetailRequest }
	| { batch: Record<string, DetailRequest> };
type DetailResult = Record<string, Details | undefined>;

// A browser callback is serialized without its outer scope. Give each caller its
// own typed entry while sharing the same in-page value and redaction policy.
export function readFields(locator: Locator, field: Field) {
	const read: (elements: Element[], field: Field) => FieldResult[] =
		inspectElements;
	return locator.evaluateAll(read, field);
}
export const readDetails: (
	source: Source,
	request: DetailQuery,
) => DetailResult = inspectElements;

function inspectElements(source: Element[], request: Field): FieldResult[];
function inspectElements(source: Source, request: DetailQuery): DetailResult;
function inspectElements(
	source: Source,
	request: Field | DetailQuery,
): FieldResult[] | DetailResult {
	function readField(
		el: Element,
		field: Field | { kind: "preview" },
	): FieldResult {
		const control =
			el instanceof HTMLInputElement ||
			el instanceof HTMLTextAreaElement ||
			el instanceof HTMLSelectElement;
		const editable = el instanceof HTMLElement && el.isContentEditable;
		if (field.kind === "preview" && !control && !editable) return null;
		const privateField = () => {
			if (control && ["password", "hidden", "file"].includes(el.type))
				return true;
			const tree = el.getRootNode();
			const ids = el.getAttribute("aria-labelledby")?.trim().split(/\s+/) ?? [];
			const labelledBy =
				tree instanceof Document || tree instanceof ShadowRoot
					? ids.map((id) => tree.getElementById(id)?.textContent)
					: [];
			const labels = control
				? Array.from(el.labels ?? [], (label) => label.textContent)
				: [];
			const attributes = [
				"id",
				"name",
				"autocomplete",
				"aria-label",
				"placeholder",
			].map((name) => el.getAttribute(name));
			return /password|secret|token|credential|\botp\b|one[- ]time|cc-|card.?number|credit.?card|cvv|cvc|\bpin\b|authorization|session.?id|api.?key|security.?code|密码|验证码|信用卡号/i.test(
				[...attributes, ...labels, ...labelledBy].join(" "),
			);
		};
		const sensitive = (control || editable) && privateField();
		if (field.kind === "preview") {
			if (sensitive) return null;
			const value = control
				? el.value
				: el instanceof HTMLElement
					? el.innerText
					: "";
			return { value: value.slice(0, 300) };
		}
		if (field.kind === "attributes") {
			return {
				attributes: Array.from(
					el.attributes,
					({ name, value }) =>
						[
							name,
							sensitive && name.toLowerCase() === "value" ? null : value,
						] as const,
				),
			};
		}
		if (field.kind === "attribute") {
			const value = el.getAttribute(field.name);
			if (!sensitive || field.name.toLowerCase() !== "value" || value === null)
				return { value };
		} else if (!control) return null;
		else if (!sensitive) return { value: el.value };
		return { value: null, redacted: true };
	}
	if ("kind" in request)
		return Array.isArray(source)
			? source.map((el) => readField(el, request))
			: [];
	function describe(element: Element, fields: DetailRequest) {
		const data: Details = {};
		if (fields.value) {
			const preview = readField(element, { kind: "preview" });
			if (preview?.value != null) data.value = preview.value;
		}
		if (fields.hint) {
			const attr = (names: string[]) =>
				names.map((name) => element.getAttribute(name)?.trim()).find(Boolean);
			const image = element.querySelector("img");
			const icon =
				image?.getAttribute("alt") ??
				element.querySelector(/* i18n-technical: CSS selector */ "svg title")
					?.textContent;
			const row = element
				.closest("tr,[role=row]")
				?.querySelector("th,td,[role=cell],[role=rowheader]")
				?.textContent?.trim();
			const hint = [
				attr(["data-testid", "data-test", "data-qa", "name", "id"]),
				icon,
				row,
			]
				.map((part) => part?.trim().replace(/\s+/g, " ").slice(0, 100))
				.filter(Boolean);
			if (hint.length) data.hint = [...new Set(hint)].join(" · ");
		}
		if (fields.expanded) {
			const expanded = element.getAttribute("aria-expanded");
			if (expanded === "true" || expanded === "false")
				data.expanded = expanded === "true";
			else if (
				element.tagName === "SUMMARY" &&
				element.parentElement?.tagName === "DETAILS"
			)
				data.expanded = element.parentElement.hasAttribute("open");
		}
		if (fields.url && element.hasAttribute("href")) {
			const href = URL.parse(
				element.getAttribute("href") ?? "",
				element.baseURI,
			);
			if (href && (href.protocol === "https:" || href.protocol === "http:"))
				data.url = href.origin + href.pathname;
		}
		return data;
	}
	const result: DetailResult = {};
	if (Array.isArray(source)) {
		if (source[0] && "single" in request)
			result.single = describe(source[0], request.single);
		return result;
	}
	if (!("batch" in request)) return result;
	// Runs in Patchright's isolated world. Its ARIA engine stores the exact
	// reference on the original element (1.66, computeAriaRef). Never infer a
	// match from DOM order or names. Unavailable or ambiguous markers fall back
	// to the driver's own aria-ref lookup, as do nodes in other documents.
	const roots: (Document | ShadowRoot)[] = [source.doc];
	for (const root of roots) {
		for (const element of root.querySelectorAll("*")) {
			if (element.shadowRoot) roots.push(element.shadowRoot);
			const ref: unknown = Object.getOwnPropertyDescriptor(element, "_ariaRef")
				?.value?.ref;
			if (typeof ref !== "string" || !Object.hasOwn(request.batch, ref))
				continue;
			const fields = request.batch[ref];
			if (fields && element.isConnected)
				result[ref] = Object.hasOwn(result, ref)
					? undefined
					: describe(element, fields);
		}
	}
	return result;
}
