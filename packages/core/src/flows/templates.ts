import type { FlowConfig } from "../config/schema.ts";

type FlowTemplateDefinition = {
	summary: string;
	flow: FlowConfig;
};

const FLOW_TEMPLATES: Record<string, FlowTemplateDefinition> = {
	smoke: {
		summary: "Open a URL and verify expected text",
		flow: {
			description: "Smoke-test a page load and verify expected text",
			variables: ["url", "expected_text"],
			steps: [
				{ command: "goto", input: { url: "{{url}}" } },
				{
					command: "assert",
					input: { type: "text-contains", operands: ["{{expected_text}}"] },
				},
				{ command: "screenshot take" },
			],
		},
	},
	"login-smoke": {
		summary: "Sign in to an environment and verify a post-login cue",
		flow: {
			description:
				"Log in to a configured environment and verify a post-login cue",
			variables: ["environment", "expected_text"],
			steps: [
				{ command: "wipe" },
				{ command: "login", input: { env: "{{environment}}" } },
				{
					command: "assert",
					input: { type: "text-contains", operands: ["{{expected_text}}"] },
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
