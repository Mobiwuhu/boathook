import { describe, expect, mock, test } from "bun:test";
import { diffApply } from "just-diff-apply";
import { BrowserOperations } from "../packages/core/src/browser/operations.ts";
import {
	clearRefs,
	createRefState,
	getRefs,
	verifyDocuments,
	withRefState,
} from "../packages/core/src/browser/refs.ts";
import { pageCommands } from "../packages/core/src/commands/definitions/page.ts";
import {
	handleSnapshot,
	readSnapshotTree,
} from "../packages/core/src/commands/snapshot.ts";
import { prepareCli } from "./support/commands.ts";
import { documentFixture } from "./support/refs.ts";

function mockPage(linked: unknown[]) {
	return {
		evaluate: async () => false,
		evaluateHandle: async () => documentFixture(),
		locator: mock((selector: string) => ({
			ariaSnapshotJSON: mock(async () => linked),
			count: async () => 0,
			evaluateAll: async () => (selector.startsWith("aria-ref=") ? [] : -1),
		})),
		title: mock(async () => "Test Page"),
	} as never;
}

test("annotation takes one structured snapshot and only resolves child or missing boxes", async () => {
	const refs = createRefState();
	const browser = new BrowserOperations({} as never);
	const box = { x: 10, y: 15, width: 120, height: 24 };
	const nested = { ...box, x: 190 };
	const tree = Array.from({ length: 64 }, (_, i) => ({
		role: "button",
		ref: `e${i + 1}`,
		box,
		name: "Repeated",
	}));
	const ariaSnapshotJSON = mock(async () => [
		...tree,
		{ role: "button", name: "Child", ref: "f2e8", box },
		{ role: "button", name: "Missing", ref: "e71" },
	]);
	const lookups: string[] = [];
	const page = {
		locator: (selector: string) => ({
			ariaSnapshotJSON,
			evaluateAll: async () => {
				expect(selector).not.toStartWith("aria-ref=");
				return -1;
			},
			elementHandle: async () => ({
				evaluateHandle: async () => documentFixture(),
				dispose: async () => {},
			}),
			boundingBox: async () => {
				lookups.push(selector);
				return selector === "aria-ref=f2e8" ? nested : null;
			},
		}),
		evaluate: async () => false,
		evaluateHandle: async () => documentFixture(),
		title: async () => "Fixture",
	};
	const { result, signal } = await browser.run(
		page as never,
		{},
		async (signal) => ({
			signal,
			result: await withRefState(refs, () =>
				handleSnapshot(
					page as never,
					{ identity: { id: "tab", refs } },
					async (annotations, version, verify) => {
						await verify();
						expect(annotations).toHaveLength(65);
						expect(annotations[0]?.box).toEqual(box);
						expect(annotations[64]).toMatchObject({
							name: "Child",
							box: nested,
						});
						return { ok: true, data: version.snapshotId };
					},
				),
			),
		}),
	);
	expect(result.ok).toBe(true);
	expect(ariaSnapshotJSON).toHaveBeenCalledTimes(1);
	expect(ariaSnapshotJSON).toHaveBeenCalledWith(
		expect.objectContaining({ mode: "ai", boxes: true, signal }),
	);
	expect(lookups).toEqual(["aria-ref=f2e8", "aria-ref=e71"]);
	expect(refs.documents).toHaveLength(2);
	expect(refs.snapshotId).toBe(result.ok && result.data);
	clearRefs(refs);
});

test("matches repeated controls by driver ref after navigation despite reordering and replacement", async () => {
	const refs = createRefState();
	const buttons = Array.from({ length: 48 }, (_, index) => ({
		role: "button",
		name: "Edit",
		ref: `f2e${index}`,
	}));
	const elements = buttons.toReversed().map((marker) => ({
		_ariaRef: marker,
		isConnected: true,
		getAttribute: (attr: string) =>
			attr === "id"
				? `id-${marker.ref}`
				: attr === "aria-expanded"
					? "false"
					: null,
		querySelector: () => null,
		closest: () => null,
	}));
	// The original has disappeared between the ARIA read and the metadata read.
	elements[1] = { ...elements[1], _ariaRef: { ...buttons[0], ref: "f2e500" } };
	const calls: string[] = [];
	const doc = {
		querySelectorAll: (selector: string) => {
			calls.push(selector);
			return elements;
		},
	};
	const page = {
		...(mockPage([]) as object),
		evaluateHandle: async () => ({
			dispose: async () => {},
			evaluate: async (
				fn: (arg: { doc: typeof doc }, fields: unknown) => unknown,
				fields: unknown,
				options?: { isolatedContext?: boolean },
			) => {
				expect(options?.isolatedContext).toBe(true);
				return fn({ doc }, fields);
			},
		}),
		locator: (selector: string) => ({
			ariaSnapshotJSON: async () => buttons,
			evaluateAll: async (
				fn: (nodes: typeof elements, arg: unknown) => unknown,
				arg: unknown,
			) => {
				if (selector.includes(":modal")) return -1;
				calls.push(selector);
				return fn(
					elements.filter((el) => `aria-ref=${el._ariaRef.ref}` === selector),
					arg,
				);
			},
		}),
	};
	const result = await withRefState(refs, () =>
		handleSnapshot(page as never, { json: true }),
	);
	expect(result.ok).toBe(true);
	if (!result.ok) throw Error(result.error);
	const nodes = (
		result.data as {
			nodes: { ref: string; hint?: string; expanded?: boolean }[];
		}
	).nodes;
	for (const [index, node] of nodes.entries()) {
		expect(refs.entries.get(node.ref)?.driverRef).toBe(buttons[index]?.ref);
		expect(node.hint).toBe(index === 46 ? undefined : `id-f2e${index}`);
		expect(node.expanded).toBe(index === 46 ? undefined : false);
	}
	expect(calls).toEqual(["*", "aria-ref=f2e46"]);
	expect(refs.documents).toHaveLength(1);
});

test("one document read covers field previews and keeps unavailable or private values absent", async () => {
	const fields = Array.from({ length: 48 }, (_, i) => ({
		role: "textbox",
		name: `Field ${i}`,
		ref: `f3e${i}`,
	}));
	const read = mock(
		async (
			_fn: unknown,
			{ batch }: { batch: Record<string, { value: boolean }> },
		) =>
			Object.fromEntries(
				Object.entries(batch)
					.toReversed()
					.flatMap(([ref, options]) => {
						expect(options.value).toBe(true);
						if (ref === "f3e2") return [];
						return [
							[ref, ref === "f3e1" ? {} : { value: ref === "f3e0" ? "" : ref }],
						];
					}),
			),
	);
	const exact: string[] = [];
	const page = {
		...(mockPage([]) as object),
		evaluateHandle: async () => ({ ...documentFixture(), evaluate: read }),
		locator: (selector: string) => ({
			ariaSnapshotJSON: async () => fields,
			evaluateAll: async () => {
				if (selector.includes(":modal")) return -1;
				exact.push(selector);
				return { single: { value: "recovered" } };
			},
		}),
	};
	const result = await handleSnapshot(page as never, { json: true });
	if (!result.ok) throw Error(result.error);
	expect(read).toHaveBeenCalledTimes(1);
	expect(exact).toEqual(["aria-ref=f3e2"]);
	const nodes = (result.data as { nodes: { value?: string }[] }).nodes;
	expect(nodes.map((n) => n.value)).toEqual([
		"",
		undefined,
		"recovered",
		...fields.slice(3).map((f) => f.ref),
	]);
	read.mockClear();
	exact.length = 0;
	const observation = await handleSnapshot(page as never, {
		json: true,
		observation: {},
	});
	expect(observation.ok).toBe(true);
	expect(read).not.toHaveBeenCalled();
	expect(exact).toEqual([]);
});

test("plain buttons share a disclosure check and keep driver metadata private", async () => {
	const locator = mock((_selector: string) => ({
		count: async () => 0,
		evaluateAll: async () => -1,
		ariaSnapshotJSON: async () =>
			Array.from({ length: 60 }, (_, i) => ({
				role: "button",
				name: `Save${i}`,
				ref: `e${i + 1}`,
			})),
	}));
	const read = mock(
		async (_fn: unknown, { batch }: { batch: Record<string, unknown> }) =>
			Object.fromEntries(Object.keys(batch).map((key) => [key, {}])),
	);
	const page = {
		...(mockPage([]) as object),
		locator,
		evaluateHandle: async () => ({ ...documentFixture(), evaluate: read }),
	};
	const result = await handleSnapshot(page as never, { json: true });
	expect(result.ok).toBe(true);
	expect(JSON.stringify(result)).not.toContain("driverRef");
	expect(read).toHaveBeenCalledTimes(1);
	expect(Object.keys(read.mock.calls[0]?.[1].batch ?? {})).toHaveLength(60);
	expect(
		locator.mock.calls.filter(([selector]) => selector.startsWith("aria-ref=")),
	).toHaveLength(0);
});

test("pins a child document before per-node enrichment and checks it again after navigation", async () => {
	const refs = createRefState();
	let replaced = false;
	let navigated = false;
	const page = {
		...(mockPage([]) as object),
		locator: (selector: string) => ({
			ariaSnapshotJSON: async () => [
				{
					role: "iframe",
					ref: "f2e1",
					children: [{ role: "button", ref: "f1e19", name: "Save" }],
				},
			],
			elementHandle: async () => {
				if (replaced) throw Error("first row has already been replaced");
				return {
					evaluateHandle: async () => ({
						evaluate: async () => !navigated,
						dispose: async () => {},
					}),
					dispose: async () => {},
				};
			},
			evaluateAll: async () => {
				if (selector === "aria-ref=f1e19") replaced = true;
				return -1;
			},
		}),
	};
	const result = await withRefState(refs, () => handleSnapshot(page as never));
	expect(result.ok).toBe(true);
	expect(replaced).toBe(true);
	expect(refs.documents).toHaveLength(2);
	refs.navigation++;
	expect(await verifyDocuments(refs)).toBe(true);
	navigated = true;
	refs.navigation++;
	expect(await verifyDocuments(refs)).toBe(false);
	expect(refs.entries.size).toBe(0);
});

describe("handleSnapshot", () => {
	test("returns interactive elements with refs in default mode", async () => {
		clearRefs();
		const page = mockPage([
			{ role: "link", name: "Home", ref: "e1" },
			{ role: "button", name: "Submit", ref: "e2" },
			{ role: "textbox", name: "Email", ref: "e3" },
		]);

		const result = await handleSnapshot(page);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain('@e1 [link] "Home"');
			expect(result.data).toContain('@e2 [button] "Submit"');
			expect(result.data).toContain('@e3 [textbox] "Email"');
			expect(result.data).toContain('[page] "Test Page"');
		}
	});

	test("interactive mode keeps headings and omits prose", async () => {
		clearRefs();
		const page = mockPage([
			{ role: "heading", name: "Title", level: 1 },
			{ role: "paragraph", text: "Some text" },
			{ role: "button", name: "OK", ref: "e1" },
		]);

		const result = await handleSnapshot(page, { interactive: true });

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("heading");
			expect(result.data).not.toContain("paragraph");
			expect(result.data).toContain('@e1 [button] "OK"');
		}
	});

	test("default shows structural elements without driver bindings", async () => {
		clearRefs();
		const page = mockPage([
			{ role: "heading", name: "Dashboard", level: 1 },
			{ role: "paragraph", text: "Welcome back." },
			{ role: "button", name: "Create", ref: "e1" },
		]);

		const result = await handleSnapshot(page);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain('[heading, level=1] "Dashboard"');
			expect(result.data).toContain('[paragraph] "Welcome back."');
			expect(result.data).toContain('@e1 [button] "Create"');
		}
	});

	test("default snapshots include generic containers and nested driver refs", async () => {
		clearRefs();
		const page = mockPage([
			{
				role: "navigation",
				name: "Main",
				ref: "e2",
				children: [
					{
						role: "generic",
						ref: "e4",
						children: [{ role: "link", name: "Home", ref: "e5" }],
					},
				],
			},
		]);
		const result = await handleSnapshot(page);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("[navigation]");
			expect(result.data).toContain("[generic]");
			expect(result.data).toContain('    @e2 [link] "Home"');
		}
		expect(getRefs().get("@e1")?.driverRef).toBe("e2");
		expect(getRefs().get("@e2")?.driverRef).toBe("e5");
	});
	test("populates ref registry", async () => {
		clearRefs();
		const page = mockPage([
			{ role: "button", name: "Save", ref: "e1" },
			{ role: "link", name: "Cancel", ref: "e2" },
		]);

		await handleSnapshot(page);

		const refs = getRefs();
		expect(refs.size).toBe(2);
		expect(refs.get("@e1")?.name).toBe("Save");
		expect(refs.get("@e2")?.name).toBe("Cancel");
	});

	test("shows duplicate indicators", async () => {
		clearRefs();
		const page = mockPage(
			[1, 2, 3].map((i) => ({ role: "button", name: "Delete", ref: `e${i}` })),
		);

		const result = await handleSnapshot(page);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("1 of 3");
			expect(result.data).toContain("2 of 3");
			expect(result.data).toContain("3 of 3");
		}
	});

	test("truncates output exceeding 10,000 characters", async () => {
		clearRefs();
		const lines = Array.from({ length: 500 }, (_, i) => ({
			role: "button",
			name: `Button with a reasonably long name number ${i + 1}`,
			ref: `e${i + 1}`,
		}));

		const page = mockPage(lines);

		const result = await handleSnapshot(page);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data.length).toBeLessThanOrEqual(10_200);
			expect(result.data).toContain("more elements");
		}
	});

	test("shows unnamed controls in default mode", async () => {
		clearRefs();
		const page = mockPage([
			{ role: "button", ref: "e1" },
			{ role: "button", name: "Valid", ref: "e2" },
		]);

		const result = await handleSnapshot(page);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Valid");
			// The unnamed button remains in the display.
			const buttonLines = result.data
				.split("\n")
				.filter((l: string) => l.includes("[button]"));
			expect(buttonLines.length).toBe(2);
		}
	});

	test("returns JSON when json option is true", async () => {
		clearRefs();
		const page = mockPage([
			{ role: "link", name: "Home", ref: "e1" },
			{ role: "button", name: "Submit", ref: "e2" },
			{ role: "textbox", name: "Email", ref: "e3" },
		]);

		const result = await handleSnapshot(page, { json: true });

		expect(result.ok).toBe(true);
		if (result.ok) {
			const parsed = result.data;
			expect(parsed.title).toBe("Test Page");
			expect(Array.isArray(parsed.nodes)).toBe(true);
			expect(parsed.nodes.length).toBeGreaterThan(0);
		}
	});

	test("returns JSON with mode flags", async () => {
		clearRefs();
		const page = mockPage([
			{ role: "heading", name: "Title", level: 1 },
			{ role: "paragraph", text: "Prose" },
			{ role: "button", name: "OK", ref: "e1" },
		]);

		const result = await handleSnapshot(page, {
			interactive: true,
			json: true,
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			const parsed = result.data;
			expect(parsed.title).toBe("Test Page");
			expect(parsed.view.interactive).toBe(true);
			expect(parsed.nodes).toHaveLength(2);
			expect(parsed.nodes).toMatchObject([
				{ role: "heading", name: "Title", level: 1 },
				{ role: "button", name: "OK", ref: "@e1" },
			]);
		}
	});

	test("default and compact views use the same original nodes and omit refs for unbound nodes", async () => {
		clearRefs();
		const page = mockPage([
			{
				role: "generic",
				ref: "e1",
				children: [
					{ role: "heading", name: "Welcome", level: 1, ref: "e2" },
					{ role: "button", name: "Submit", active: true, ref: "e3" },
					{ role: "button", name: "No driver ID", disabled: true },
				],
			},
		]);
		const full = await handleSnapshot(page);
		const compact = await handleSnapshot(page, { compact: true });
		expect(full.ok && full.data).toContain("[generic]");
		expect(compact.ok && compact.data).not.toContain("[generic]");
		for (const result of [full, compact]) {
			expect(result.ok && result.data).toContain(
				'@e1 [heading, level=1] "Welcome"',
			);
			expect(result.ok && result.data).toContain('@e2 [button] "Submit"');
			expect(result.ok && result.data).not.toContain("@e3");
		}
		expect(getRefs().get("@e2")?.driverRef).toBe("e3");
	});
	test("invalid snapshot scopes never start a driver capture or retire published refs", async () => {
		const refs = createRefState();
		const identity = { id: "t-1", refs };
		await withRefState(refs, async () => {
			await handleSnapshot(
				mockPage([{ role: "button", name: "Save", ref: "e15" }]),
				{ identity },
			);
			const previous = refs.entries;
			const id = refs.snapshotId;
			expect(id).toStartWith("s-");
			for (const [count, code] of [
				[0, "ELEMENT_NOT_FOUND"],
				[2, "AMBIGUOUS_TARGET"],
			] as const) {
				const ariaSnapshotJSON = mock(async () => []);
				const page = {
					evaluate: async () => false,
					evaluateHandle: async () => documentFixture(),
					locator: () => ({
						evaluateAll: async () => -1,
						count: async () => count,
						ariaSnapshotJSON,
					}),
				};
				await expect(
					handleSnapshot(page as never, { identity, selector: "button" }),
				).rejects.toMatchObject({ code });
				expect(ariaSnapshotJSON).not.toHaveBeenCalled();
				expect(refs.snapshotId).toBe(id);
				expect(refs.entries).toBe(previous);
			}
		});
	});
	test("snapshot ID and driver references commit or retire together", async () => {
		const refs = createRefState();
		const identity = { id: "t-1", refs };
		await withRefState(refs, async () => {
			const original = mockPage([{ role: "button", name: "Save", ref: "e15" }]);
			await handleSnapshot(original, { identity });
			const id = refs.snapshotId;
			expect(id).toStartWith("s-");
			const previous = [...refs.entries.keys()];
			expect(previous.length).toBe(1);
			const before = {
				...(original as object),
				evaluateHandle: async () => {
					throw Error("before driver");
				},
			};
			expect(
				(await handleSnapshot(before as never, { identity })).ok,
			).toBeFalse();
			expect(refs.snapshotId).toBe(id);
			expect([...refs.entries.keys()]).toEqual(previous);
			const dispose = mock(async () => {});
			const after = {
				...(mockPage([
					{ role: "button", name: "Other", ref: "e16" },
				]) as object),
				evaluateHandle: async () => ({ ...documentFixture(), dispose }),
				title: async () => {
					throw Error("after driver");
				},
			};
			expect(
				(await handleSnapshot(after as never, { identity })).ok,
			).toBeFalse();
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(refs.snapshotId).toBeUndefined();
			expect(refs.entries.size).toBe(0);
			expect(refs.stale).toBeTrue();
			expect((await handleSnapshot(original, { identity })).ok).toBeTrue();
			expect(refs.stale).toBeFalse();
			expect(refs.snapshotId).toStartWith("s-");
			expect(refs.snapshotId).not.toBe(id);
			const fresh = refs.snapshotId;
			await expect(readSnapshotTree(after as never)).rejects.toThrow(
				"after driver",
			);
			expect(refs.snapshotId).toBe(fresh);
			expect([...refs.entries.keys()]).not.toEqual(previous);
		});
	});
	test("returns error when ariaSnapshotJSON fails", async () => {
		clearRefs();
		const page = {
			evaluate: async () => false,
			evaluateHandle: async () => documentFixture(),
			locator: mock((_s: string) => ({
				evaluateAll: async () => -1,
				ariaSnapshotJSON: mock(() =>
					Promise.reject(new Error("Accessibility not available")),
				),
			})),
			title: mock(() => Promise.resolve("Test")),
		} as never;

		const result = await handleSnapshot(page);

		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Accessibility not available");
		}
	});
});

test("a cancelled capture cannot publish or leak handles", async () => {
	const state = createRefState();
	const stop = new AbortController();
	const dispose = mock(async () => {});
	const page = {
		...(mockPage([{ role: "button", name: "Stale", ref: "e17" }]) as object),
		evaluateHandle: async () => ({ ...documentFixture(), dispose }),
		title: async () => {
			stop.abort();
			return "Cancelled";
		},
	};
	const result = await withRefState(
		state,
		() => handleSnapshot(page as never),
		stop.signal,
	);
	expect(result.ok).toBe(false);
	expect(state.generation).toBe(0);
	expect(state.entries.size).toBe(0);
	expect(dispose).toHaveBeenCalledTimes(1);
});

test("equal driver tokens are stable only within one tab and document generation", async () => {
	const first = createRefState();
	const second = createRefState();
	const page = mockPage([{ role: "button", name: "Save", ref: "e24" }]);
	const read = async (state: typeof first) =>
		withRefState(state, async () => {
			const result = await handleSnapshot(page, { json: true });
			expect(result.ok).toBe(true);
			const ref = [...state.entries.keys()][0];
			expect(ref).toMatch(/^@e[0-9]+$/);
			expect(result.ok && result.data).toMatchObject({
				nodes: [{ ref, name: "Save" }],
			});
			return ref;
		});
	const names = await Promise.all([read(first), read(second)]);
	expect(await read(first)).toBe(names[0]);
	first.navigation++;
	names.push(await read(first));
	expect(new Set(names).size).toBe(3);
	expect(first.entries.size).toBe(1);
});

test("fragment navigation keeps a document alive and replacement releases it once", async () => {
	const state = createRefState();
	let present = true;
	const dispose = mock(async () => {});
	const page = {
		...(mockPage([{ role: "button", name: "Save", ref: "e17" }]) as object),
		evaluateHandle: async () => ({ dispose, evaluate: async () => present }),
	};
	await withRefState(state, () => handleSnapshot(page as never));
	state.navigation++;
	expect(await verifyDocuments(state)).toBe(true);
	expect(dispose).not.toHaveBeenCalled();
	present = false;
	state.navigation++;
	expect(await verifyDocuments(state)).toBe(false);
	expect(state.entries.size).toBe(0);
	expect(dispose).toHaveBeenCalledTimes(1);
});

describe("read-only snapshot search", () => {
	const prepare = (...args: string[]) =>
		prepareCli(pageCommands.snapshot, "snapshot", args);
	const rows = [
		{ role: "button", name: "Edit", ref: "e1" },
		{ role: "button", name: "Notes", ref: "e2" },
		{ role: "button", name: "Edit", ref: "e3" },
		{ role: "button", name: "Edit", ref: "e4" },
	];
	async function run(json: boolean, ...args: string[]) {
		const action = prepare(...args);
		if (!action.ok) throw new Error(action.error);
		const state = createRefState();
		const page = mockPage([
			{ role: "group", name: "Orders", ref: "e8", children: rows },
		]);
		const result = await withRefState(state, () =>
			action.run({
				target: () => page,
				request: { json },
				identity: { id: "tab", refs: state },
			} as never),
		);
		if (!result.ok) throw new Error(result.error);
		const entries = [...state.entries.values()];
		clearRefs(state);
		return { entries, data: result.data };
	}
	test("reports every match, preserves original paths and publishes only displayed hits", async () => {
		const { data, entries } = await run(
			true,
			"--regex",
			"^Edit$",
			"--max-results",
			"2",
		);
		expect(
			entries.map((e) => [e.driverRef, e.nthMatch, e.totalMatches]),
		).toEqual([
			["e1", 0, 3],
			["e3", 1, 3],
		]);
		expect(JSON.parse(JSON.stringify(data))).toMatchObject({
			search: { total: 3, shown: 2, truncated: true },
			nodes: [
				{
					name: "Orders",
					children: [
						{ name: "Edit", matchPath: [0, 0], ref: entries[0]?.ref },
						{ name: "Notes" },
						{ name: "Edit", matchPath: [0, 2], ref: entries[1]?.ref },
					],
				},
			],
		});
		expect(JSON.stringify(data).match(/"ref":/g)).toHaveLength(2);
	});
	test("literal matching ignores case, respects view and distinguishes an empty result", async () => {
		const { data, entries } = await run(
			true,
			"-i",
			"--text",
			"eDiT",
			"--max-results",
			"1",
		);
		expect(data).toMatchObject({
			search: { total: 3, shown: 1, truncated: true },
			nodes: [{ matchPath: [0], ref: entries[0]?.ref }, { name: "Notes" }],
		});
		for (const args of [
			["--text", ".*"],
			["--regex", "^edit$"],
			["--depth", "0", "--text", "Edit"],
		]) {
			const noMatch = await run(true, ...args);
			expect(noMatch.data).toMatchObject({
				search: { total: 0, shown: 0, truncated: false },
				nodes: [],
			});
			expect(noMatch.entries).toEqual([]);
		}
	});
	test("plain text marks hits and keeps the full duplicate count", async () => {
		const { data, entries } = await run(
			false,
			"--text",
			"edit",
			"--max-results",
			"1",
		);
		expect(data).toContain(`> ${entries[0]?.ref} [button] "Edit" (1 of 3)`);
		expect(data).toContain('[group] "Orders"');
		expect(data).toContain('[button] "Notes"');
		expect(entries).toHaveLength(1);
	});
	test("rejects invalid input before a snapshot can replace any refs", () => {
		for (const args of [
			["--text"],
			["--regex", ""],
			["--regex", "("],
			["--regex", "(a+)+"],
			["--text", "a", "--regex", "b"],
			["--text", "a", "--text", "b"],
			["--max-results", "1"],
			...["0", "-1", "1.5", "9007199254740992"].map((value) => [
				"--text",
				"x",
				"--max-results",
				value,
			]),
		]) {
			expect(prepare(...args)).toMatchObject({
				ok: false,
				code: "INVALID_ARGUMENTS",
			});
		}
	});
});

test("compact replies require the immediately preceding JSON view, document and driver identity", async () => {
	const refs = createRefState();
	const identity = { id: "t", refs };
	const take = (
		since?: string,
		token = "e1",
		name = "Save",
		interactive = false,
	) => {
		const page = mockPage([{ role: "button", name, ref: token }]);
		return withRefState(refs, () =>
			handleSnapshot(page, { identity, json: true, since, interactive }),
		);
	};
	const first = await take();
	expect(first).toMatchObject({
		ok: true,
		data: { kind: "full", nodes: [{ name: "Save" }] },
	});
	const base = refs.snapshotId;
	expect(refs.entries.size).toBe(1);
	const unchanged = await take(base);
	expect(unchanged).toMatchObject({
		ok: true,
		data: {
			kind: "unchanged",
			tabId: "t",
			snapshotId: refs.snapshotId,
			baseSnapshotId: base,
			baseRevision: 1,
			revision: 2,
			refsInvalidated: true,
		},
	});
	expect(unchanged).not.toHaveProperty("data.nodes");
	expect(refs.snapshotId).not.toBe(base);
	expect(refs.entries.size).toBe(0);
	expect(await take(refs.snapshotId)).toMatchObject({
		data: { kind: "unchanged", baseRevision: 2 },
	});
	expect(await take(base)).toMatchObject({ data: { kind: "full" } });
	expect(await take(refs.snapshotId, "e9")).toMatchObject({
		data: { kind: "full", nodes: [{ name: "Save" }] },
	});
	expect(await take(refs.snapshotId, "e9", "Submit")).toMatchObject({
		data: { kind: "full" },
	});
	expect(await take(refs.snapshotId, "e9", "Submit", true)).toMatchObject({
		data: { kind: "full" },
	});
	refs.navigation++;
	expect(await take(refs.snapshotId, "e9", "Submit", true)).toMatchObject({
		data: { kind: "full" },
	});
	expect(refs.entries.size).toBe(1);
	clearRefs(refs);
});

test("a narrow scope uses the captured document to read one expansion state, with no per-element lookup", async () => {
	const lookups: string[] = [];
	const button = {
		_ariaRef: { ref: "f2e8" },
		isConnected: true,
		getAttribute: (key: string) => (key === "aria-expanded" ? "false" : null),
	};
	const doc = { querySelectorAll: () => [button], querySelector: () => null };
	const page = {
		evaluate: async () => false,
		evaluateHandle: async () => ({
			evaluate: async (
				fn: (arg: { doc: typeof doc }, input: unknown) => unknown,
				arg: unknown,
			) => fn({ doc }, arg),
			dispose: async () => {},
		}),
		title: async () => "Scoped",
		locator: (selector: string) => {
			lookups.push(selector);
			return {
				ariaSnapshotJSON: async () => [
					{ name: "Edit", role: "button", ref: "f2e8" },
				],
				count: async () => 1,
				evaluateAll: async () => -1,
			};
		},
	};
	const result = await handleSnapshot(page as never, {
		selector: "#row",
		json: true,
	});
	expect(result).toMatchObject({
		ok: true,
		data: { nodes: [{ name: "Edit", expanded: false }] },
	});
	expect(lookups).toEqual(["css=#row"]);
});

describe("observed snapshot changes", () => {
	function fixture() {
		const refs = createRefState();
		const rows = Array.from({ length: 40 }, (_, i) => ({
			role: "button",
			ref: `e${i + 1}`,
			name: `Task ${i}`,
		}));
		const page = mockPage([{ role: "main", children: rows }]);
		const take = async (
			json = true,
			interactive = false,
			observation = true,
		) => {
			const reply = await withRefState(refs, () =>
				handleSnapshot(page, {
					identity: { id: "t", refs },
					json,
					interactive,
					observation: observation ? { baseId: refs.snapshotId } : undefined,
				}),
			);
			if (!reply.ok) throw new Error(reply.error);
			return JSON.parse(JSON.stringify(reply.data));
		};
		return { refs, rows, take };
	}
	test("patches reconstruct nested nodes and refs, including edits at both ends", async () => {
		const { refs, rows, take } = fixture();
		const first = await take(true, false, false);
		const id = first.snapshotId;
		rows[0].name = "New";
		rows.pop();
		const next = await take();
		expect(next).toMatchObject({
			kind: "delta",
			baseSnapshotId: id,
			baseRevision: 1,
			revision: 2,
		});
		expect(next).not.toHaveProperty("nodes");
		diffApply(first.nodes, next.patch);
		rows.push({ role: "button", ref: "e234", name: "New task" });
		const third = await take();
		expect(third.kind).toBe("delta");
		diffApply(first.nodes, third.patch);
		const same = await take();
		expect(same).toMatchObject({
			kind: "unchanged",
			baseSnapshotId: third.snapshotId,
			baseRevision: 3,
			revision: 4,
		});
		expect(same).not.toHaveProperty("nodes");
		expect(same).not.toHaveProperty("patch");
		expect(refs.entries.size).toBe(rows.length);
		expect((await take(true, false, false)).nodes).toEqual(first.nodes);
		clearRefs(refs);
	});
	test("plain snapshots always return the tree and a mismatched action base cannot yield a patch", async () => {
		const { refs, rows, take } = fixture();
		const first = await take();
		const second = await take(true, false, false);
		expect(second.kind).toBe("full");
		expect(second.nodes).toEqual(first.nodes);
		const result = await withRefState(refs, () =>
			handleSnapshot(mockPage([{ role: "main", children: rows }]), {
				identity: { id: "t", refs },
				json: true,
				observation: { baseId: first.snapshotId },
			}),
		);
		expect(result).toMatchObject({
			ok: true,
			data: { kind: "full", nodes: first.nodes },
		});
		clearRefs(refs);
	});
	test("uses full trees when filters, formats, documents or most rows change", async () => {
		const { refs, rows, take } = fixture();
		expect((await take()).kind).toBe("full");
		expect((await take(true, true)).kind).toBe("full");
		expect((await take(false)).startsWith("full ")).toBeTrue();
		rows[3].name = "Ready";
		const text = await take(false);
		expect(text).toStartWith("delta ");
		expect(text).toMatch(/- .*Task 3/);
		expect(text).toMatch(/\+ .*Ready/);
		expect(await take(false)).toStartWith("unchanged ");
		const before = await take();
		expect(before.kind).toBe("full");
		refs.navigation++;
		const after = await take();
		expect(after.kind).toBe("full");
		expect(after.nodes).not.toEqual(before.nodes);
		for (const row of rows) row.name += " edited";
		expect((await take()).kind).toBe("full");
		clearRefs(refs);
	});
	test("does not retain truncated text or oversized JSON", async () => {
		const { refs, rows, take } = fixture();
		rows[0].name = "x".repeat(270000);
		const text = await take(false);
		expect(text).toStartWith(`full r1 ${refs.snapshotId}\n`);
		expect(refs.baseline).toBeUndefined();
		expect((await take()).kind).toBe("full");
		expect(refs.baseline).toBeUndefined();
		clearRefs(refs);
	});
});
