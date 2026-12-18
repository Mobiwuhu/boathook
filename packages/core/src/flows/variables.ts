import { t } from "@boathook/i18n";
import { z } from "incur";

export const flowVariableAssignment = z.string().regex(/^\w+=.*$/s, {
	error: () => t("flows.variables.expectedKeyValueWordCharacterKey"),
});

export function parseAssignments(
	values: string[] = [],
): Record<string, string> {
	return Object.fromEntries(
		values.map((value) => {
			const equals = value.indexOf("=");
			return [value.slice(0, equals), value.slice(equals + 1)];
		}),
	);
}

export function missingFlowVariables(
	required: string[] = [],
	vars: Record<string, string>,
) {
	return required.filter((variable) => !Object.hasOwn(vars, variable));
}

export function parseVars(args: string[]): Record<string, string> {
	const assignments: string[] = [];

	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--var") {
			const next = args[i + 1];
			if (!next) continue;

			if (!next.includes("=")) continue;
			assignments.push(next);
			i++;
		}
	}

	return parseAssignments(assignments);
}

export function interpolateVars(
	template: string,
	vars: Record<string, string>,
	onMissing?: (key: string) => never,
): string {
	return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => {
		return Object.hasOwn(vars, key)
			? (vars[key] ?? match)
			: (onMissing?.(key) ?? match);
	});
}
