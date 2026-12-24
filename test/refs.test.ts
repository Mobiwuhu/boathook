import { describe, expect, mock, test } from "bun:test";
import {
	type AccessibilityNode,
	clearRefs,
	createRefState,
	fromAriaSnapshot,
	getRefs,
	getRefsGeneration,
	isStale,
	markStale,
	resolveLocator,
	resolveRef,
	verifyDocuments,
} from "../packages/core/src/browser/refs.ts";
import { assignRefs } from "./support/refs.ts";

test("a cancelled document check cannot invalidate later refs", async () => {
	const state = createRefState();
	const late = Promise.withResolvers<boolean>();
	state.documents = [
		{
			evaluate: () => late.promise,
			dispose: async () => {},
		} as (typeof state.documents)[number],
	];
	state.navigation++;
	const controller = new AbortController();
	const pending = verifyDocuments(state, controller.signal);
	controller.abort(new Error("expired"));
	await expect(pending).rejects.toThrow("expired");
	state.snapshotId = "new";
	late.resolve(false);
	await Bun.sleep(0);
	expect(state.snapshotId).toBe("new");
	expect(state.stale).toBe(false);
});

function makeNode(
	role: string,
	name: string,
	children?: AccessibilityNode[],
): AccessibilityNode {
	return { role, name, children };
}

describe("fromAriaSnapshot", () => {
	test("preserves nested text, punctuation, levels and state", () => {
		const [root] = fromAriaSnapshot([
			{
				role: "main",
				children: [
					"Hello: world",
					{ role: "heading", name: "Title", level: 2 },
					{ role: "paragraph", text: "Welcome back." },
					{ role: "checkbox", checked: "mixed", disabled: true, ref: "e1" },
					{ role: "tab", name: "Selected", selected: true },
					{ role: "button", expanded: true },
				],
			},
		]);
		expect(root?.children).toEqual([
			{ role: "text", name: "Hello: world" },
			{ role: "heading", name: "Title", level: 2 },
			{ role: "paragraph", name: "Welcome back." },
			{
				role: "checkbox",
				name: "",
				checked: "mixed",
				disabled: true,
				driverRef: "e1",
			},
			{ role: "tab", name: "Selected", selected: true },
			{ role: "button", name: "", expanded: true },
		]);
	});
	test("never uses a field value as a name or copies unfiltered metadata", () => {
		const raw = [
			{ role: "textbox", text: "private", placeholder: "private" },
			{ role: "searchbox", text: "private" },
			{ role: "textbox", name: "Label", text: "private" },
			{ role: "link", name: "Home", url: "/path?secret=private" },
		];
		const nodes = fromAriaSnapshot(raw);
		expect(nodes.map((node) => node.name)).toEqual(["", "", "Label", "Home"]);
		expect(JSON.stringify(nodes)).not.toContain("private");
	});
});

describe("assignRefs", () => {
	test("assigns sequential refs to interactive elements", () => {
		const nodes = [
			makeNode("link", "Home"),
			makeNode("button", "Submit"),
			makeNode("textbox", "Email"),
		];

		const refs = assignRefs(nodes, "default");

		expect(refs.size).toBe(3);
		expect(refs.get("@e1")?.role).toBe("link");
		expect(refs.get("@e1")?.name).toBe("Home");
		expect(refs.get("@e2")?.role).toBe("button");
		expect(refs.get("@e3")?.role).toBe("textbox");
	});

	test("interactive mode skips prose and keeps heading context", () => {
		const nodes = [
			makeNode("heading", "Title"),
			makeNode("paragraph", "Some text"),
			makeNode("button", "Click me"),
		];

		const refs = assignRefs(nodes, "interactive");

		expect(refs.size).toBe(2);
		expect(refs.get("@e1")?.role).toBe("heading");
		expect(refs.get("@e2")?.role).toBe("button");
	});

	test("walks tree depth-first for nested nodes", () => {
		const nodes = [
			makeNode("navigation", "Nav", [
				makeNode("link", "Home"),
				makeNode("link", "About"),
			]),
			makeNode("button", "Submit"),
		];

		const refs = assignRefs(nodes, "default");

		expect(refs.get("@e1")?.name).toBe("Nav");
		expect(refs.get("@e2")?.name).toBe("Home");
		expect(refs.get("@e3")?.name).toBe("About");
		expect(refs.get("@e4")?.name).toBe("Submit");
	});

	test("increments generation on each call", () => {
		clearRefs();
		const nodes = [makeNode("button", "OK")];

		const gen1 = getRefsGeneration();
		assignRefs(nodes, "default");
		const gen2 = getRefsGeneration();
		assignRefs(nodes, "default");
		const gen3 = getRefsGeneration();

		expect(gen2).toBe(gen1 + 1);
		expect(gen3).toBe(gen2 + 1);
	});

	test("clears stale flag on new assignment", () => {
		clearRefs();
		const nodes = [makeNode("button", "OK")];

		markStale();
		expect(isStale()).toBe(true);

		assignRefs(nodes, "default");
		expect(isStale()).toBe(false);
	});

	test("assigns original-node refs to unnamed interactive controls", () => {
		const nodes = [makeNode("button", ""), makeNode("button", "Valid")];

		const refs = assignRefs(nodes, "default");

		expect(refs.size).toBe(2);
		expect(refs.get("@e2")?.name).toBe("Valid");
	});

	test("handles duplicate role+name by tracking count", () => {
		const nodes = [
			makeNode("button", "Delete"),
			makeNode("button", "Delete"),
			makeNode("button", "Delete"),
		];

		const refs = assignRefs(nodes, "default");

		expect(refs.size).toBe(3);
		expect(refs.get("@e1")?.nthMatch).toBe(0);
		expect(refs.get("@e1")?.totalMatches).toBe(3);
		expect(refs.get("@e2")?.nthMatch).toBe(1);
		expect(refs.get("@e3")?.nthMatch).toBe(2);
	});

	test("accepts a single root node with children", () => {
		const tree: AccessibilityNode = makeNode("WebArea", "Page", [
			makeNode("button", "OK"),
		]);

		const refs = assignRefs(tree, "default");
		expect(refs.size).toBe(1);
		expect(refs.get("@e1")?.name).toBe("OK");
	});
});

describe("resolveRef", () => {
	test("returns entry for valid ref", () => {
		clearRefs();
		assignRefs([makeNode("button", "Submit")], "default");

		const result = resolveRef("@e1");
		expect("ref" in result).toBe(true);
		if ("ref" in result) {
			expect(result.role).toBe("button");
			expect(result.name).toBe("Submit");
		}
	});

	test("returns error for unknown ref", () => {
		clearRefs();
		assignRefs([makeNode("button", "Submit")], "default");

		const result = resolveRef("@e99");
		expect("error" in result).toBe(true);
		if ("error" in result) {
			expect(result.error).toContain("Unknown ref");
			expect(result.error).toContain("boathook --session NAME snapshot");
		}
	});

	test("returns stale error when refs are stale", () => {
		clearRefs();
		assignRefs([makeNode("button", "Submit")], "default");
		markStale();

		const result = resolveRef("@e1");
		expect("error" in result).toBe(true);
		if ("error" in result) {
			expect(result.error).toContain("stale");
			expect(result.error).toContain("boathook --session NAME snapshot");
		}
	});

	test("returns error when no refs exist", () => {
		clearRefs();

		const result = resolveRef("@e1");
		expect("error" in result).toBe(true);
	});
});

describe("clearRefs", () => {
	test("removes all refs", () => {
		assignRefs([makeNode("button", "OK")], "default");
		expect(getRefs().size).toBeGreaterThan(0);

		clearRefs();
		expect(getRefs().size).toBe(0);
	});
});

describe("markStale", () => {
	test("sets stale flag", () => {
		clearRefs();
		assignRefs([makeNode("button", "OK")], "default");

		expect(isStale()).toBe(false);
		markStale();
		expect(isStale()).toBe(true);
	});
});

describe("resolveLocator", () => {
	function mockPage() {
		const locatorResult = { _type: "css-locator" };
		const roleResult = {
			_type: "role-locator",
			nth: mock(() => ({ _type: "role-locator-nth" })),
		};
		return {
			locator: mock((_sel: string) => ({ first: () => locatorResult })),
			getByRole: mock(
				(_role: string, _opts?: Record<string, unknown>) => roleResult,
			),
			_locatorResult: locatorResult,
			_roleResult: roleResult,
		};
	}

	test("returns CSS locator for non-ref string", () => {
		const page = mockPage();
		const result = resolveLocator(page as any, ".btn");
		expect("locator" in result).toBe(true);
		if ("locator" in result) {
			expect(page.locator).toHaveBeenCalledWith(".btn");
		}
	});

	test("targets the driver node directly for ref strings", () => {
		clearRefs();
		assignRefs([makeNode("button", "Submit")], "default");
		const page = mockPage();

		const result = resolveLocator(page as any, "@e1");
		expect("locator" in result).toBe(true);
		if ("locator" in result) {
			expect(page.locator).toHaveBeenCalledWith("aria-ref=e1");
			expect(page.getByRole).not.toHaveBeenCalled();
		}
	});

	test("returns error for unknown ref", () => {
		clearRefs();
		assignRefs([makeNode("button", "Submit")], "default");
		const page = mockPage();

		const result = resolveLocator(page as any, "@e99");
		expect("error" in result).toBe(true);
	});

	test("returns error for stale ref", () => {
		clearRefs();
		assignRefs([makeNode("button", "Submit")], "default");
		markStale();
		const page = mockPage();

		const result = resolveLocator(page as any, "@e1");
		expect("error" in result).toBe(true);
		if ("error" in result) {
			expect(result.error).toContain("stale");
		}
	});
});
