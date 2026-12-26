import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { t } from "@boathook/i18n";
import { callerPath } from "@boathook/plugin-sdk";
import { compileSafePattern } from "@boathook/plugin-sdk/utilities";
import { errors, type Page } from "playwright";
import { z } from "zod";
import { driverOptions } from "../browser/driver.ts";
import type { Response } from "../ipc/protocol.ts";
import { jsonResponse } from "../ipc/result.ts";

type SchemaIssue = { path: (string | number)[] } & (
	| { code: "REJECTED" | "ENUM" }
	| { code: "TYPE"; expected: string; actual: string }
	| { code: "PATTERN"; pattern: string }
	| { code: "REQUIRED"; key: string }
);

type ApiAssertion = { passed: boolean } & (
	| {
			kind: "status" | "timing" | "maxSize";
			expected: number;
			actual: number | null;
			reason?: "BODY_UNAVAILABLE" | "TIMING_UNAVAILABLE";
	  }
	| {
			kind: "bodyContains" | "bodyNotContains";
			text: string;
			expected: boolean;
			actual: boolean | null;
			reason?: "BODY_UNAVAILABLE";
	  }
	| { kind: "header"; header: string; expected: string; actual: string | null }
	| {
			kind: "schema";
			schemaPath: string;
			expected: true;
			actual: boolean | null;
			reason?: "BODY_UNAVAILABLE" | "INVALID_JSON";
			issues?: SchemaIssue[];
			issueCount?: number;
			truncated?: boolean;
	  }
);

const httpToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const sizeUnits = { kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
const decimal = z
	.string()
	.regex(/^[0-9]+$/, {
		error: () => t("commands.apiAssert.expectedDecimalInteger"),
	})
	.transform(Number);
const header = z
	.string()
	.refine(
		(entry) => {
			const separator = entry.indexOf(":");
			return separator > 0 && httpToken.test(entry.slice(0, separator).trim());
		},
		{ error: () => t("commands.apiAssert.expectedResponseHeaderAsNameValue") },
	)
	.transform((entry) => {
		const separator = entry.indexOf(":");
		return {
			name: entry.slice(0, separator).trim(),
			value: entry.slice(separator + 1).trim(),
		};
	});

export const apiAssertOptions = z.object({
	status: decimal.pipe(z.number().int().min(100).max(599)).optional(),
	method: z
		.string()
		.regex(httpToken, {
			error: () => t("commands.apiAssert.expectedAnHttpMethod"),
		})
		.transform((method) => method.toUpperCase())
		.optional(),
	schema: callerPath().optional(),
	timing: z
		.string()
		.regex(/^<?[0-9]+ms$/, {
			error: () => t("commands.apiAssert.expectedTimingLimitSuchAsMs"),
		})
		.transform((value) => Number(value.replace(/^</, "").slice(0, -2)))
		.pipe(z.number().int().nonnegative())
		.optional(),
	bodyContains: z.string().min(1).optional(),
	bodyNotContains: z.string().min(1).optional(),
	maxSize: z
		.string()
		.regex(/^[0-9]+(kb|mb|gb)?$/i, {
			error: () => t("commands.apiAssert.expectedByteLimitSuchAsKb"),
		})
		.transform((value) => {
			const unit = value.slice(-2).toLowerCase();
			return Object.hasOwn(sizeUnits, unit)
				? Number(value.slice(0, -2)) * sizeUnits[unit as keyof typeof sizeUnits]
				: Number(value);
		})
		.pipe(z.number().int().nonnegative())
		.optional(),
	header: z.array(header).optional(),
});

const jsonTypes = [
	"null",
	"boolean",
	"object",
	"array",
	"number",
	"integer",
	"string",
] as const;
type JsonSchema =
	| boolean
	| {
			type?: (typeof jsonTypes)[number];
			enum?: unknown[];
			pattern?: string;
			required?: string[];
			properties?: Record<string, JsonSchema>;
			items?: JsonSchema;
	  };

const jsonSchema: z.ZodType<JsonSchema> = z.lazy(() =>
	z.union([
		z.boolean(),
		z.strictObject({
			$schema: z.string().optional(),
			$id: z.string().optional(),
			title: z.string().optional(),
			description: z.string().optional(),
			type: z.enum(jsonTypes).optional(),
			enum: z.array(z.unknown()).min(1).optional(),
			pattern: z
				.string()
				.refine(
					(pattern) => {
						try {
							compileSafePattern(pattern);
							return true;
						} catch {
							return false;
						}
					},
					{ error: () => t("commands.apiAssert.invalidOrUnsafeSchemaPattern") },
				)
				.optional(),
			required: z.array(z.string()).optional(),
			properties: z.record(z.string(), jsonSchema).optional(),
			items: jsonSchema.optional(),
		}),
	]),
);

export function prepareApiAssert({
	schema,
	...options
}: z.output<typeof apiAssertOptions>): Omit<
	z.output<typeof apiAssertOptions>,
	"schema"
> & {
	schema?: { path: string; rules: JsonSchema };
} {
	if (!schema) return options;
	try {
		return {
			...options,
			schema: {
				path: schema,
				rules: jsonSchema.parse(JSON.parse(readFileSync(schema, "utf8"))),
			},
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			t("commands.apiAssert.cannotValidateResponseAgainst", {
				schema,
				message,
			}),
		);
	}
}

export async function handleApiAssert(
	page: Page,
	urlPattern: string,
	options: ReturnType<typeof prepareApiAssert>,
	json = false,
): Promise<Response> {
	const {
		status: expectedStatus,
		method: expectedMethod,
		schema,
		timing: timingBudget,
		bodyContains,
		bodyNotContains,
		maxSize,
		header: expectedHeaders = [],
	} = options;
	const wait = driverOptions();

	try {
		// Wait for a matching network response
		const response = await page.waitForResponse((resp) => {
			const url = resp.url();
			const method = resp.request().method();
			const urlMatch = url.includes(urlPattern);
			const methodMatch = !expectedMethod || method === expectedMethod;
			return urlMatch && methodMatch;
		}, wait);

		const { requestStart, responseStart } = response.request().timing();
		const timing =
			requestStart >= 0 && responseStart >= requestStart
				? responseStart - requestStart
				: null;
		const status = response.status();
		const method = response.request().method();
		const url = response.url();

		let bodyFailure: string | undefined;
		const bytes = await response.body().catch((error: unknown) => {
			bodyFailure =
				t("commands.apiAssert.readResponseBody") +
				(error instanceof Error ? error.message : String(error));
			return null;
		});
		const body = bytes?.toString("utf8");
		const size = bytes?.byteLength ?? null;
		const assertions: ApiAssertion[] = [];
		const lines: string[] = [];
		function record(assertion: ApiAssertion, display: () => [string, string]) {
			assertions.push(assertion);
			if (!json) {
				const [label, detail] = display();
				lines.push(
					`  ${assertion.passed ? "[PASS]" : "[FAIL]"} ${label}: ${detail}`,
				);
			}
		}
		if (expectedStatus !== undefined)
			record(
				{
					kind: "status",
					expected: expectedStatus,
					actual: status,
					passed: status === expectedStatus,
				},
				() => [
					t("commands.apiAssert.label.status"),
					t("commands.apiAssert.expectedStatus", { status, expectedStatus }),
				],
			);
		if (timingBudget !== undefined)
			record(
				{
					kind: "timing",
					expected: timingBudget,
					actual: timing,
					passed: timing !== null && timing <= timingBudget,
					...(timing === null && { reason: "TIMING_UNAVAILABLE" as const }),
				},
				() => [
					t("commands.apiAssert.label.timing"),
					timing === null
						? t("commands.apiAssert.responseTimingUnavailable")
						: t("commands.apiAssert.msBudgetMsMax", { timing, timingBudget }),
				],
			);
		const unavailable =
			body === undefined ? { reason: "BODY_UNAVAILABLE" as const } : {};
		for (const [kind, text, expected] of [
			["bodyContains", bodyContains, true],
			["bodyNotContains", bodyNotContains, false],
		] as const) {
			if (!text) continue;
			const actual = body?.includes(text) ?? null;
			record(
				{
					kind,
					text,
					expected,
					actual,
					passed: actual === expected,
					...unavailable,
				},
				() => [
					expected
						? t("commands.apiAssert.bodyContains")
						: t("commands.apiAssert.bodyNotContains"),
					bodyFailure ?? text,
				],
			);
		}
		if (maxSize !== undefined)
			record(
				{
					kind: "maxSize",
					expected: maxSize,
					actual: size,
					passed: size !== null && size <= maxSize,
					...unavailable,
				},
				() => [
					t("commands.apiAssert.label.size"),
					size === null
						? (bodyFailure ?? t("commands.apiAssert.responseBodyUnavailable"))
						: t("commands.apiAssert.sizeLimit", {
								size: formatBytes(size),
								limit: formatBytes(maxSize),
							}),
				],
			);
		const headers = expectedHeaders.length ? response.headers() : {};
		for (const { name: headerName, value: expected } of expectedHeaders) {
			const header = headerName.toLowerCase();
			const actual = Object.hasOwn(headers, header)
				? (headers[header] ?? null)
				: null;
			record(
				{
					kind: "header",
					header,
					expected,
					actual,
					passed: expected === "*" ? actual !== null : actual === expected,
				},
				() => [
					t("commands.apiAssert.headerLabel", { headerName }),
					expected === "*"
						? (actual ?? t("commands.apiAssert.notPresent"))
						: t("commands.apiAssert.expectedHeaderValue", {
								actualValue: actual,
								expectedValue: expected,
							}),
				],
			);
		}
		if (schema) {
			const base = {
				kind: "schema",
				schemaPath: schema.path,
				expected: true,
			} as const;
			const label = () => t("commands.apiAssert.label.schema");
			let parsed: unknown;
			let parseFailure: string | undefined;
			if (body !== undefined) {
				try {
					parsed = JSON.parse(body);
				} catch (error) {
					parseFailure = error instanceof Error ? error.message : String(error);
				}
			}
			if (body === undefined || parseFailure !== undefined) {
				record(
					{
						...base,
						passed: false,
						actual: null,
						reason: body === undefined ? "BODY_UNAVAILABLE" : "INVALID_JSON",
					},
					() => [
						label(),
						t("commands.apiAssert.validationError") +
							(parseFailure ??
								bodyFailure ??
								t("commands.apiAssert.responseBodyUnavailable")),
					],
				);
			} else {
				const result = validateSchema(parsed, schema.rules);
				const passed = result.issueCount === 0;
				record({ ...base, passed, actual: passed, ...result }, () => [
					label(),
					passed
						? t("commands.apiAssert.validAgainst", { path: schema.path })
						: result.issues.map(formatIssue).join("; "),
				]);
			}
		}
		const result = { url, method, status, timing, size, assertions };
		const passed = assertions.filter((a) => a.passed).length;
		const allPassed = passed === assertions.length;
		if (json) {
			return allPassed
				? jsonResponse(result)
				: {
						ok: false,
						error: t("commands.apiAssert.resultAssertionsPassed", {
							passed,
							length: assertions.length,
						}),
						report: jsonResponse(result),
						details: {
							failedAssertions: assertions.flatMap((a, index) =>
								a.passed ? [] : [index],
							),
						},
					};
		}

		const duration = timing === null ? "" : ` (${timing.toFixed(1)}ms)`;
		lines.unshift(
			t("commands.apiAssert.apiAssert", { method, url, status, duration }),
		);
		lines.push("");
		lines.push(
			t("commands.apiAssert.resultAssertionsPassed", {
				passed,
				length: assertions.length,
			}),
		);

		const report = lines.join("\n");
		return allPassed
			? { ok: true, data: report }
			: { ok: false, error: report };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (err instanceof errors.TimeoutError) {
			return {
				ok: false,
				details: {
					reason: "RESPONSE_TIMEOUT",
					urlPattern,
					timeoutMs: wait.timeout,
					...(expectedMethod && { method: expectedMethod }),
				},
				error: t("commands.apiAssert.noMatchingRequestWithinMs", {
					urlPattern,
					timeout: wait.timeout,
				}),
			};
		}
		return {
			ok: false,
			details: { reason: "EVALUATION_FAILED", urlPattern },
			error: t("commands.apiAssert.apiAssertionFailed", { message }),
		};
	}
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Minimal JSON Schema validator supporting type, required, properties, items, enum, pattern.
 */
function validateSchema(data: unknown, schema: JsonSchema) {
	// Keep only a bounded sample. Paths preserve arbitrary property names without including response values.
	const issues: SchemaIssue[] = [];
	let issueCount = 0;
	function report(issue: SchemaIssue) {
		issueCount++;
		if (issues.length < 3) issues.push(issue);
	}
	function visit(data: unknown, schema: JsonSchema, path: SchemaIssue["path"]) {
		if (typeof schema === "boolean") {
			if (!schema) report({ code: "REJECTED", path });
			return;
		}
		const actual = Array.isArray(data)
			? "array"
			: data === null
				? "null"
				: typeof data;
		if (
			schema.type &&
			schema.type !== actual &&
			!(schema.type === "integer" && Number.isInteger(data))
		) {
			report({ code: "TYPE", path, expected: schema.type, actual });
			return;
		}
		if (
			schema.enum &&
			!schema.enum.some((value) => isDeepStrictEqual(value, data))
		)
			report({ code: "ENUM", path });
		if (
			schema.pattern !== undefined &&
			typeof data === "string" &&
			!compileSafePattern(schema.pattern).test(data)
		)
			report({ code: "PATTERN", path, pattern: schema.pattern });
		if (Array.isArray(data) && schema.items !== undefined) {
			for (const [i, item] of data.entries())
				visit(item, schema.items, [...path, i]);
		} else if (actual === "object" && data !== null) {
			const object = data as Record<string, unknown>;
			for (const key of schema.required ?? []) {
				if (!Object.hasOwn(object, key))
					report({ code: "REQUIRED", path, key });
			}
			for (const [key, rules] of Object.entries(schema.properties ?? {})) {
				if (Object.hasOwn(object, key))
					visit(object[key], rules, [...path, key]);
			}
		}
	}
	visit(data, schema, []);
	return { issues, issueCount, truncated: issueCount > issues.length };
}

function formatIssue(issue: SchemaIssue) {
	const path = `${issue.path.map((part) => (typeof part === "number" ? `[${part}]` : `.${part}`)).join("")}`;
	switch (issue.code) {
		case "REJECTED":
			return t("commands.apiAssert.schemaRejectsValue", { path });
		case "TYPE":
			return t("commands.apiAssert.expectedTypeGot", {
				path,
				type: issue.expected,
				actualType: issue.actual,
			});
		case "ENUM":
			return t("commands.apiAssert.valueNotInEnum", { path });
		case "PATTERN":
			return t("commands.apiAssert.doesNotMatchPattern", {
				path,
				pattern: issue.pattern,
			});
		case "REQUIRED":
			return t("commands.apiAssert.missingRequiredProperty", {
				path,
				key: issue.key,
			});
	}
}
