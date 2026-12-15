import { describe, expect, mock, test } from "bun:test";
import { handleForm } from "../packages/core/src/commands/form.ts";

function mockFormPage(
	fields: Record<string, { role: string }> = {},
	labels: Record<string, { tagName: string }> = {},
	placeholders: Record<string, { tagName: string }> = {},
) {
	const match = (found: boolean) => ({
		found,
		or(other: { found: boolean }) {
			return match(found || other.found);
		},
		count: async () => Number(found),
		setChecked: mock(async () => {}),
		evaluate: async () => false,
		elementHandle: async () => ({
			fill: mock(async () => {}),
			evaluate: async () => ({ actualLength: 0 }),
			dispose: async () => {},
		}),
	});
	return {
		getByRole: (role: string, { name }: { name: string }) =>
			match(fields[name]?.role === role),
		getByLabel: (name: string) => match(Object.hasOwn(labels, name)),
		getByPlaceholder: (name: string) =>
			match(Object.hasOwn(placeholders, name)),
	} as never;
}

describe("handleForm", () => {
	// ── Argument validation ──────────────────────────────────────────

	test("returns error when --data is missing", async () => {
		const page = mockFormPage();
		const result = await handleForm(page, []);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("Usage");
	});

	test("returns error for invalid JSON", async () => {
		const page = mockFormPage();
		const result = await handleForm(page, ["--data", "not-json"]);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("Invalid JSON");
	});

	test("returns error for non-object JSON", async () => {
		const page = mockFormPage();
		const result = await handleForm(page, ["--data", "[1,2,3]"]);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("must be a JSON object");
	});

	test("returns error for unknown flags", async () => {
		const page = mockFormPage();
		const result = await handleForm(page, ["--data", '{"x":"y"}', "--bogus"]);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("Unknown flag");
	});

	// ── Role-based matching (existing behaviour) ─────────────────────

	test("fills a textbox matched by accessible name", async () => {
		const page = mockFormPage({ Username: { role: "textbox" } });
		const result = await handleForm(page, [
			"--data",
			'{"Username":"testuser"}',
		]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Username");
			expect(result.data).not.toContain("testuser");
			expect(result.data).toContain("Filled");
		}
	});

	test("checks a checkbox matched by accessible name", async () => {
		const page = mockFormPage({ Subscribe: { role: "checkbox" } });
		const result = await handleForm(page, ["--data", '{"Subscribe":true}']);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Subscribe");
			expect(result.data).toContain("true");
		}
	});

	// ── Label fallback (existing behaviour) ──────────────────────────

	test("fills via getByLabel when role matching misses", async () => {
		const page = mockFormPage({}, { Email: { tagName: "input" } });
		const result = await handleForm(page, ["--data", '{"Email":"a@b.com"}']);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.data).not.toContain("a@b.com");
	});

	// ── Key normalisation: trailing colon ────────────────────────────

	test("strips trailing colon from field key before matching", async () => {
		const page = mockFormPage({ Username: { role: "textbox" } });
		const result = await handleForm(page, [
			"--data",
			'{"Username:":"testuser"}',
		]);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Username:");
			expect(result.data).toContain("Filled");
		}
	});

	test("strips trailing colon from boolean field key", async () => {
		const page = mockFormPage({ "Remember me": { role: "checkbox" } });
		const result = await handleForm(page, ["--data", '{"Remember me:":true}']);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.data).toContain("Remember me:");
			expect(result.data).toContain("true");
		}
	});

	// ── Key normalisation: whitespace ────────────────────────────────

	test("trims whitespace from field key before matching", async () => {
		const page = mockFormPage({ Email: { role: "textbox" } });
		const result = await handleForm(page, ["--data", '{" Email ":"a@b.com"}']);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.data).toContain("Filled");
	});

	// ── Placeholder fallback ─────────────────────────────────────────

	test("fills via getByPlaceholder when role and label both miss", async () => {
		const page = mockFormPage(
			{},
			{},
			{ "Enter your email": { tagName: "input" } },
		);
		const result = await handleForm(page, [
			"--data",
			'{"Enter your email":"a@b.com"}',
		]);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.data).toContain("Filled");
	});

	test("fills via getByPlaceholder for normalised key", async () => {
		const page = mockFormPage({}, {}, { "Search here": { tagName: "input" } });
		const result = await handleForm(page, [
			"--data",
			'{"Search here:":"query"}',
		]);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.data).toContain("Filled");
	});

	// ── Error when nothing matches ───────────────────────────────────

	test("reports error with original key when no matching field found", async () => {
		const page = mockFormPage();
		const result = await handleForm(page, ["--data", '{"Nonexistent:":"val"}']);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("Nonexistent:");
			expect(result.error).toContain("no matching form field found");
		}
	});

	// ── Mixed success / failure ──────────────────────────────────────

	test("reports partial failure when some fields match and others don't", async () => {
		const page = mockFormPage({ Username: { role: "textbox" } });
		const result = await handleForm(page, [
			"--data",
			'{"Username":"user","Missing":"val"}',
		]);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("✓ Username");
			expect(result.error).toContain("✗ Missing");
		}
	});
});
