import { describe, expect, mock, test } from "bun:test";
import {
	clearRefs,
	createRefState,
	getRefs,
	verifyDocuments,
	withRefState,
} from "../packages/core/src/browser/refs.ts";
import {
	handleSnapshot,
	readSnapshotTree,
} from "../packages/core/src/commands/snapshot.ts";
import { documentFixture } from "./support/refs.ts";

function mockPage(ariaOutput: string) {
	let id = 0;
	const linked = ariaOutput.replace(
		/^([ ]*- (?:button|link|textbox) "[^"]*")$/gm,
		(_, key) => `${key} [ref=e${++id}]`,
	);
	return {
		evaluateHandle: async () => documentFixture(),
		locator: mock((selector: string) => ({
			ariaSnapshot: mock(async () => linked),
			evaluateAll: async () => (selector.startsWith("aria-ref=") ? [] : -1),
		})),
		title: mock(async () => "Test Page"),
	} as never;
}

describe("handleSnapshot", () => {
	test("returns interactive elements with refs in default mode", async () => {
		clearRefs();
		const page = mockPage(
			`- link "Home"\n- button "Submit"\n- textbox "Email"`,
		);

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
		const page = mockPage(
			`- heading "Title" [level=1]\n- paragraph: Some text\n- button "OK"`,
		);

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
		const page = mockPage(
			`- heading "Dashboard" [level=1]\n- paragraph: Welcome back.\n- button "Create"`,
		);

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
		const page = mockPage(
			'- navigation "Main" [ref=e2]:\n  - generic [ref=e4]:\n    - link "Home" [ref=e5]',
		);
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
		const page = mockPage(`- button "Save"\n- link "Cancel"`);

		await handleSnapshot(page);

		const refs = getRefs();
		expect(refs.size).toBe(2);
		expect(refs.get("@e1")?.name).toBe("Save");
		expect(refs.get("@e2")?.name).toBe("Cancel");
	});

	test("shows duplicate indicators", async () => {
		clearRefs();
		const page = mockPage(
			`- button "Delete"\n- button "Delete"\n- button "Delete"`,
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
		const lines = Array.from(
			{ length: 500 },
			(_, i) => `- button "Button with a reasonably long name number ${i + 1}"`,
		).join("\n");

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
		const page = mockPage(`- button ""\n- button "Valid"`);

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
		const page = mockPage(
			`- link "Home"\n- button "Submit"\n- textbox "Email"`,
		);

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
		const page = mockPage(`- heading "Title" [level=1]\n- button "OK"`);

		const result = await handleSnapshot(page, {
			interactive: true,
			json: true,
		});

		expect(result.ok).toBe(true);
		if (result.ok) {
			const parsed = result.data;
			expect(parsed.title).toBe("Test Page");
			expect(Array.isArray(parsed.nodes)).toBe(true);
		}
	});

	test("default and compact views use the same original nodes and omit refs for unbound nodes", async () => {
		clearRefs();
		const page = mockPage(
			'- generic [ref=e1]:\n  - heading "Welcome" [level=1] [ref=e2]\n  - button "Submit" [active] [ref=e3]\n  - button "No driver ID" [disabled]',
		);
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
			await handleSnapshot(mockPage('- button "Save" [ref=e15]'), { identity });
			const previous = refs.entries;
			const id = refs.snapshotId;
			expect(id).toStartWith("s-");
			for (const [count, code] of [
				[0, "ELEMENT_NOT_FOUND"],
				[2, "AMBIGUOUS_TARGET"],
			] as const) {
				const ariaSnapshot = mock(async () => "");
				const page = {
					evaluateHandle: async () => documentFixture(),
					locator: () => ({
						evaluateAll: async () => -1,
						count: async () => count,
						ariaSnapshot,
					}),
				};
				await expect(
					handleSnapshot(page as never, { identity, selector: "button" }),
				).rejects.toMatchObject({ code });
				expect(ariaSnapshot).not.toHaveBeenCalled();
				expect(refs.snapshotId).toBe(id);
				expect(refs.entries).toBe(previous);
			}
		});
	});
	test("snapshot ID and driver references commit or retire together", async () => {
		const refs = createRefState();
		const identity = { id: "t-1", refs };
		await withRefState(refs, async () => {
			const original = mockPage('- button "Save" [ref=e15]');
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
				...(mockPage('- button "Other" [ref=e16]') as object),
				evaluateHandle: async () => ({ dispose }),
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
	test("returns error when ariaSnapshot fails", async () => {
		clearRefs();
		const page = {
			evaluateHandle: async () => documentFixture(),
			locator: mock((_s: string) => ({
				evaluateAll: async () => -1,
				ariaSnapshot: mock(() =>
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
		...(mockPage('- button "Stale" [ref=e17]') as object),
		evaluateHandle: async () => ({ dispose }),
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

test("equal driver tokens have distinct public refs on each tab and snapshot", async () => {
	const first = createRefState();
	const second = createRefState();
	const page = mockPage('- button "Save" [ref=e24]');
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
	names.push(await read(first));
	expect(new Set(names).size).toBe(3);
	expect(first.entries.size).toBe(1);
});

test("fragment navigation keeps a document alive and replacement releases it once", async () => {
	const state = createRefState();
	let present = true;
	const dispose = mock(async () => {});
	const page = {
		...(mockPage('- button "Save" [ref=e17]') as object),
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
