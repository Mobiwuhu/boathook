import { requireTemplateLoginSession } from "@boathook/core";
import { text } from "@optique/core/message";
import type { Suggestion } from "@optique/core/parser";
import {
	type CommandDescription,
	commandFlags,
	describeCommands,
	flattenCommands,
} from "./discovery.ts";
import {
	completionFlag,
	completionShell,
	globalFlags,
	shells,
} from "./options.ts";
import { parseInvocation } from "./parse.ts";

type CompletionNode = {
	description?: string;
	flags: string[];
	firstArgumentValues?: string[];
	children: Map<string, CompletionNode>;
};

function node(): CompletionNode {
	return { flags: [], children: new Map() };
}

function completionTree(descriptions: CommandDescription[]) {
	const root = node();
	root.flags = globalFlags;
	for (const command of flattenCommands(descriptions)) {
		let parent = root;
		for (const name of command.name.split(" ")) {
			let child = parent.children.get(name);
			if (!child) {
				child = node();
				parent.children.set(name, child);
			}
			parent = child;
		}
		parent.description = command.description.replace(/\s+/g, " ");
		parent.flags = commandFlags(command);
		const firstArgument = Object.values(
			command.schema?.args?.properties ?? {},
		)[0];
		if (typeof firstArgument === "object")
			parent.firstArgumentValues = firstArgument.enum?.filter(
				(value): value is string => typeof value === "string",
			);
		for (const subcommand of command.subcommands ?? []) {
			if (!parent.children.has(subcommand))
				parent.children.set(subcommand, {
					...node(),
					flags: commandFlags(command.actions?.[subcommand] ?? command),
				});
		}
	}
	return root;
}

export async function completeFromShell(argv: string[]): Promise<boolean> {
	if (argv[0] !== completionFlag) return false;
	const shell = completionShell.safeParse(argv[1]).data;
	if (!shell) return true;
	const current = argv.length > 2 ? (argv.at(-1) ?? "") : "";
	let parsed: ReturnType<typeof parseInvocation>;
	try {
		parsed = parseInvocation(argv.slice(2, -1));
	} catch {
		return true;
	}
	const { options: target, words: path } = parsed;
	let session: string | undefined;
	if (path[0] === "plugin")
		session = target.draft
			? await requireTemplateLoginSession(target.draft).catch(() => undefined)
			: (target.session ?? process.env.BOATHOOK_SESSION);
	const commands = await describeCommands({
		session,
		timeout: 150,
		useInstalledOnError: true,
	});
	let active = completionTree(commands);
	let matched = 0;
	for (const token of path) {
		const child = active.children.get(token);
		if (!child) break;
		active = child;
		matched++;
	}
	const suggestions: Suggestion[] = [];
	function suggest(value: string, description?: string) {
		if (value.startsWith(current))
			suggestions.push({
				kind: "literal",
				text: value,
				description: description ? [text(description)] : undefined,
			});
	}
	if (current.startsWith("-")) {
		for (const flag of active.flags) suggest(flag);
	} else {
		for (const [name, child] of active.children)
			suggest(name, child.description);
		if (matched === path.length)
			for (const value of active.firstArgumentValues ?? []) suggest(value);
	}
	// Optique 1.4 emits one NUL-delimited pair per zsh chunk, but its
	// generated script reads one pair per line. Bash and fish supply newlines.
	const chunks = shells[shell].encodeSuggestions(suggestions);
	process.stdout.write([...chunks].join(shell === "zsh" ? "\n" : ""));
	return true;
}
