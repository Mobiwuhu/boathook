import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { flowSchema } from "../../../packages/core/src/config/schema.ts";
import { configInputSchema } from "../../../packages/core/src/config/session.ts";

/** Arbitrary for a valid success condition */
const arbSuccessCondition = fc.oneof(
	fc.record({ urlContains: fc.string({ minLength: 1 }) }),
	fc.record({ urlPattern: fc.string({ minLength: 1 }) }),
	fc.record({ elementVisible: fc.string({ minLength: 1 }) }),
);

/** Arbitrary for a valid environment config */
const arbEnvironment = fc.record({
	loginUrl: fc.webUrl(),
	userEnvVar: fc.string({ minLength: 1, maxLength: 30 }),
	passEnvVar: fc.string({ minLength: 1, maxLength: 30 }),
	successCondition: arbSuccessCondition,
});

/** Arbitrary for a valid minimal config */
const arbValidConfig = fc
	.array(
		fc.tuple(
			fc
				.string({ minLength: 1, maxLength: 20 })
				.filter((s) => /^\w+$/.test(s) && s !== "__proto__"),
			arbEnvironment,
		),
		{ minLength: 1, maxLength: 5 },
	)
	.map((entries) => ({
		environments: Object.fromEntries(entries),
	}));

const arbFlowStep = fc.record({
	command: fc.constantFrom("goto", "click", "snapshot", "network", "plugin"),
	input: fc.record({ values: fc.array(fc.string(), { maxLength: 4 }) }),
});

/** Arbitrary for a valid flow condition */
const arbFlowCondition = fc.oneof(
	fc.record({ urlContains: fc.string({ minLength: 1 }) }),
	fc.record({ elementVisible: fc.string({ minLength: 1 }) }),
	fc.record({ textVisible: fc.string({ minLength: 1 }) }),
);

describe("config validation — property-based tests", () => {
	test("valid configs always pass validation", () => {
		fc.assert(
			fc.property(arbValidConfig, (config) => {
				const result = configInputSchema.safeParse(config);
				expect(result.success).toBe(true);
			}),
		);
	});

	test("safe parsing returns a result for arbitrary inputs", () => {
		fc.assert(
			fc.property(fc.anything(), (data) => {
				const result = configInputSchema.safeParse(data);
				expect(typeof result.success).toBe("boolean");
			}),
		);
	});

	test("environments can be omitted", () => {
		fc.assert(
			fc.property(
				fc.record({
					commands: fc.record({
						timeout: fc
							.integer({ min: 1, max: 60000 })
							.map((value) => `${value}ms`),
					}),
				}),
				(config) => {
					const result = configInputSchema.safeParse(config);
					expect(result.success).toBe(true);
				},
			),
		);
	});

	test("removing a required field from any environment produces an error", () => {
		const requiredFields = [
			"loginUrl",
			"userEnvVar",
			"passEnvVar",
			"successCondition",
		] as const;

		fc.assert(
			fc.property(
				arbValidConfig,
				fc.constantFrom(...requiredFields),
				(config, fieldToRemove) => {
					// Pick the first environment and remove a required field
					const envNames = Object.keys(config.environments);
					if (envNames.length === 0) return;

					const broken = JSON.parse(JSON.stringify(config));
					delete broken.environments[envNames[0]][fieldToRemove];

					const result = configInputSchema.safeParse(broken);
					expect(result.success).toBe(false);
				},
			),
		);
	});
});

describe("flow file validation — property-based tests", () => {
	test("valid command steps in branches and loops pass validation", () => {
		fc.assert(
			fc.property(
				arbFlowCondition,
				fc.array(arbFlowStep, { minLength: 1, maxLength: 5 }),
				fc.integer({ min: 0, max: 100 }),
				(condition, steps, maxIterations) => {
					const flow = {
						steps: [
							// biome-ignore lint/suspicious/noThenProperty: flow branch schema.
							{ if: { condition, then: steps } },
							{ while: { condition, steps, maxIterations } },
						],
					};
					expect(flowSchema.safeParse(flow).success).toBe(true);
				},
			),
		);
	});

	test("command steps with numeric operands are rejected", () => {
		fc.assert(
			fc.property(arbFlowStep, fc.integer(), (step, invalid) => {
				expect(
					flowSchema.safeParse({
						steps: [
							{ ...step, input: { values: [...step.input.values, invalid] } },
						],
					}).success,
				).toBe(false);
			}),
		);
	});
});
