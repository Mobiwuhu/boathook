import type { Page } from "playwright";
import type { Response } from "../ipc/protocol.ts";
import type { ModelSettings } from "./model-options.ts";

const MAX_STEPS = 20;

export function buildSystemPrompt(
	env: string | undefined,
	usage: string,
): string {
	return `You are a browser automation planner. Given a user's instruction and the current page state, output a JSON array of boathook CLI commands to achieve the goal.

Available boathook commands:
${usage}

Rules:
- Output ONLY a JSON array of command strings, nothing else
- Format each string as the command name followed by its arguments
- Maximum ${MAX_STEPS} commands
- Use "snapshot" before clicking/filling to get @refs
- Use only the commands listed above
- If login is needed and --env is available, use "login --env <name>"
${env ? `- Available environment for login: ${env}` : ""}

Example output:
["goto https://example.com", "snapshot", "click @e1", "screenshot take"]`;
}

export function buildUserPrompt(
	currentUrl: string,
	instruction: string,
): string {
	return `Page context: Current page: ${currentUrl}\n\nInstruction: ${instruction}`;
}

export function parseCommandList(raw: string): string[] | null {
	const jsonMatch = raw.match(/\[[\s\S]*\]/);
	if (!jsonMatch) return null;

	try {
		const parsed = JSON.parse(jsonMatch[0]);
		if (
			!Array.isArray(parsed) ||
			parsed.some(
				(command) =>
					typeof command !== "string" ||
					!command.trim() ||
					/[\r\n]/.test(command),
			)
		)
			return null;
		return parsed;
	} catch {
		return null;
	}
}

export function capCommands(commands: string[]): string[] {
	if (commands.length > MAX_STEPS) {
		return commands.slice(0, MAX_STEPS);
	}
	return commands;
}

export function formatDryRun(commands: string[]): string {
	const lines = commands.map(
		(cmd, i) => `  ${i + 1}. boathook --session NAME ${cmd}`,
	);
	return `Planned commands:\n${lines.join("\n")}`;
}

export function formatPlan(commands: string[]): string {
	const lines = commands.map(
		(cmd, i) => `  ${i + 1}. boathook --session NAME ${cmd}`,
	);
	return `Planned ${commands.length} commands:\n${lines.join("\n")}\n\nExecute these commands sequentially to complete the task.`;
}

export async function handleDo(
	page: Page,
	instruction: string,
	{
		dryRun,
		env,
		model,
		baseUrl,
		resolvedProvider,
		key,
	}: ModelSettings & { dryRun?: boolean; env?: string },
	usage: string,
): Promise<Response> {
	const apiKey = process.env[key];
	if (!apiKey)
		return { ok: false, error: `${key} environment variable is required.` };
	// Get current page context
	const currentUrl = page.url();

	// Build prompts
	const systemPrompt = buildSystemPrompt(env, usage);
	const userPrompt = buildUserPrompt(currentUrl, instruction);

	try {
		let commandsJson: string;

		if (resolvedProvider === "anthropic") {
			const resp = await fetch("https://api.anthropic.com/v1/messages", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-api-key": apiKey,
					"anthropic-version": "2023-06-01",
				},
				body: JSON.stringify({
					model: model,
					max_tokens: 1024,
					system: systemPrompt,
					messages: [{ role: "user", content: userPrompt }],
				}),
			});
			if (!resp.ok) {
				const body = await resp.text();
				return {
					ok: false,
					error: `Anthropic API error (${resp.status}): ${body.slice(0, 200)}`,
				};
			}
			const data = (await resp.json()) as {
				content?: { text?: string }[];
			};
			commandsJson = data.content?.[0]?.text ?? "[]";
		} else {
			// Base URL is expected to already include the API version segment
			// (e.g. https://openrouter.ai/api/v1), matching assert-ai
			const apiBase = (baseUrl ?? "https://api.openai.com/v1").replace(
				/\/$/,
				"",
			);
			const resp = await fetch(`${apiBase}/chat/completions`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model: model,
					messages: [
						{ role: "system", content: systemPrompt },
						{ role: "user", content: userPrompt },
					],
					max_tokens: 1024,
				}),
			});
			if (!resp.ok) {
				const body = await resp.text();
				return {
					ok: false,
					error: `OpenAI API error (${resp.status}): ${body.slice(0, 200)}`,
				};
			}
			const data = (await resp.json()) as {
				choices?: { message?: { content?: string } }[];
			};
			commandsJson = data.choices?.[0]?.message?.content ?? "[]";
		}

		// Parse the command list
		const commands = parseCommandList(commandsJson);
		if (!commands) {
			return {
				ok: false,
				error: `Failed to parse LLM response as command list: ${commandsJson.slice(0, 200)}`,
			};
		}

		if (commands.length === 0) {
			return { ok: false, error: "LLM returned empty command list." };
		}

		const capped = capCommands(commands);

		// Dry run: just show commands
		if (dryRun) {
			return { ok: true, data: formatDryRun(capped) };
		}

		return { ok: true, data: formatPlan(capped) };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: `Natural language planning failed: ${message}`,
		};
	}
}
