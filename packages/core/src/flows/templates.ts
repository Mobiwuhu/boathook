import { t } from "@boathook/i18n";
import type { FlowConfig } from "../config/schema.ts";

type FlowTemplateDefinition = {
	summary: string;
	flow: FlowConfig;
};

const FLOW_TEMPLATES: Record<string, FlowTemplateDefinition> = {
	smoke: {
		summary: t("flows.templates.openUrlAndVerifyExpectedText"),
		flow: {
			description: t("flows.templates.smokeTestPageLoadAndVerify"),
			variables: ["url", "expected_text"],
			steps: [
				{ command: "goto", input: { url: "{{url}}" } },
				{
					command: "assert text-contains",
					input: {
						text: /* i18n-technical: Machine-readable syntax or value */ "{{expected_text}}",
					},
				},
				{ command: "screenshot take" },
			],
		},
	},
	"login-smoke": {
		summary: t("flows.templates.testSignInInFreshSession"),
		flow: {
			description: t("flows.templates.useNewSessionWithoutTemplateCheck"),
			variables: ["environment", "expected_text"],
			steps: [
				{ command: "login", input: { env: "{{environment}}" } },
				{
					command: "assert text-contains",
					input: {
						text: /* i18n-technical: Machine-readable syntax or value */ "{{expected_text}}",
					},
				},
				{ command: "screenshot take" },
			],
		},
	},
};

export function getFlowTemplate(
	name: string,
): FlowTemplateDefinition | undefined {
	return FLOW_TEMPLATES[name];
}

export function getFlowTemplateNames(): string[] {
	return Object.keys(FLOW_TEMPLATES).sort();
}

export function formatFlowTemplateList(): string {
	return Object.entries(FLOW_TEMPLATES)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, template]) => `  ${name}  ${template.summary}`)
		.join("\n");
}
