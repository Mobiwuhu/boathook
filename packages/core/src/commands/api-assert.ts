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

type ApiAssertResult = {
	url: string;
	method: string;
	status: number;
	timing: number | null;
	size: number | null;
	assertions: {
		kind:
			| "status"
			| "timing"
			| "bodyContains"
			| "bodyNotContains"
			| "maxSize"
			| "header"
			| "schema";
		header?: string;
		name: string;
		passed: boolean;
		detail: string;
	}[];
};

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
		const assertions: ApiAssertResult["assertions"] = [];

		// Status assertion
		if (expectedStatus !== undefined) {
			assertions.push({
				kind: "status",
				name: t("commands.apiAssert.label.status"),
				passed: status === expectedStatus,
				detail: t("commands.apiAssert.expectedStatus", {
					status,
					expectedStatus,
				}),
			});
		}

		// Timing assertion
		if (timingBudget !== undefined) {
			assertions.push({
				kind: "timing",
				name: t("commands.apiAssert.label.timing"),
				passed: timing !== null && timing <= timingBudget,
				detail:
					timing === null
						? t("commands.apiAssert.responseTimingUnavailable")
						: t("commands.apiAssert.msBudgetMsMax", { timing, timingBudget }),
			});
		}

		// Body contains
		if (bodyContains) {
			assertions.push({
				kind: "bodyContains",
				name: t("commands.apiAssert.bodyContains"),
				passed: body?.includes(bodyContains) === true,
				detail: bodyFailure ?? bodyContains,
			});
		}

		// Body not contains
		if (bodyNotContains) {
			assertions.push({
				kind: "bodyNotContains",
				name: t("commands.apiAssert.bodyNotContains"),
				passed: body?.includes(bodyNotContains) === false,
				detail: bodyFailure ?? bodyNotContains,
			});
		}

		// Max size
		if (maxSize !== undefined) {
			assertions.push({
				kind: "maxSize",
				name: t("commands.apiAssert.label.size"),
				passed: size !== null && size <= maxSize,
				detail:
					size === null
						? (bodyFailure ?? t("commands.apiAssert.responseBodyUnavailable"))
						: t("commands.apiAssert.sizeLimit", {
								size: formatBytes(size),
								limit: formatBytes(maxSize),
							}),
			});
		}

		// Header assertion
		const headers = expectedHeaders.length ? response.headers() : {};
		for (const { name: headerName, value: expectedValue } of expectedHeaders) {
			const key = headerName.toLowerCase();
			const actualValue = Object.hasOwn(headers, key)
				? (headers[key] ?? null)
				: null;

			if (expectedValue === "*") {
				assertions.push({
					kind: "header",
					header: key,
					name: t("commands.apiAssert.headerLabel", {
						headerName: headerName.trim(),
					}),
					passed: actualValue !== null,
					detail: actualValue ?? t("commands.apiAssert.notPresent"),
				});
			} else {
				assertions.push({
					kind: "header",
					header: key,
					name: t("commands.apiAssert.headerLabel", {
						headerName: headerName.trim(),
					}),
					passed: actualValue === expectedValue,
					detail: t("commands.apiAssert.expectedHeaderValue", {
						actualValue,
						expectedValue,
					}),
				});
			}
		}

		// Schema validation
		if (schema) {
			try {
				if (body === undefined)
					throw new Error(
						bodyFailure ?? t("commands.apiAssert.responseBodyUnavailable"),
					);
				const issues = validateSchema(JSON.parse(body), schema.rules);
				assertions.push({
					kind: "schema",
					name: t("commands.apiAssert.label.schema"),
					passed: issues.length === 0,
					detail: issues.length
						? issues.slice(0, 3).join("; ")
						: t("commands.apiAssert.validAgainst", { path: schema.path }),
				});
			} catch (error) {
				assertions.push({
					kind: "schema",
					name: t("commands.apiAssert.label.schema"),
					passed: false,
					detail:
						t("commands.apiAssert.validationError") +
						(error instanceof Error ? error.message : String(error)),
				});
			}
		}

		const result: ApiAssertResult = {
			url,
			method,
			status,
			timing,
			size,
			assertions,
		};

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
					};
		}

		const duration = timing === null ? "" : ` (${timing.toFixed(1)}ms)`;
		const lines = [
			t("commands.apiAssert.apiAssert", { method, url, status, duration }),
		];
		for (const a of assertions) {
			lines.push(`  ${a.passed ? "[PASS]" : "[FAIL]"} ${a.name}: ${a.detail}`);
		}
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
				error: t("commands.apiAssert.noMatchingRequestWithinMs", {
					urlPattern,
					timeout: wait.timeout,
				}),
			};
		}
		return {
			ok: false,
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
function validateSchema(
	data: unknown,
	schema: JsonSchema,
	path = "$",
): string[] {
	if (typeof schema === "boolean")
		return schema ? [] : [t("commands.apiAssert.schemaRejectsValue", { path })];
	const actualType = Array.isArray(data)
		? "array"
		: data === null
			? "null"
			: typeof data;
	if (
		schema.type &&
		schema.type !== actualType &&
		!(schema.type === "integer" && Number.isInteger(data))
	)
		return [
			t("commands.apiAssert.expectedTypeGot", {
				path,
				type: schema.type,
				actualType,
			}),
		];
	const issues: string[] = [];
	if (
		schema.enum &&
		!schema.enum.some((value) => isDeepStrictEqual(value, data))
	)
		issues.push(t("commands.apiAssert.valueNotInEnum", { path }));
	if (
		schema.pattern !== undefined &&
		typeof data === "string" &&
		!compileSafePattern(schema.pattern).test(data)
	)
		issues.push(
			t("commands.apiAssert.doesNotMatchPattern", {
				path,
				pattern: schema.pattern,
			}),
		);
	if (Array.isArray(data) && schema.items !== undefined) {
		const items = schema.items;
		for (const [index, item] of data.entries())
			issues.push(...validateSchema(item, items, `${path}[${index}]`));
	} else if (actualType === "object" && data !== null) {
		const object = data as Record<string, unknown>;
		for (const key of schema.required ?? []) {
			if (!Object.hasOwn(object, key))
				issues.push(
					t("commands.apiAssert.missingRequiredProperty", { path, key }),
				);
		}
		for (const [key, rules] of Object.entries(schema.properties ?? {})) {
			if (Object.hasOwn(object, key))
				issues.push(...validateSchema(object[key], rules, `${path}.${key}`));
		}
	}
	return issues;
}
