import { requireTemplateLoginSession } from "@boathook/core";
import { Completions } from "incur";
import {
	type CommandDescription,
	commandFlags,
	describeCommands,
	flattenCommands,
} from "./discovery.ts";
import { globalFlags } from "./options.ts";
import { globalArgsEnd, parseArgs } from "./parse.ts";

type Shell = "bash" | "zsh" | "fish";

function isShell(value?: string): value is Shell {
	return value === "bash" || value === "zsh" || value === "fish";
}

export function generateCompletions(shell: string): string | null {
	if (!isShell(shell)) return null;
	// macOS still ships Bash 3.2, which lacks the nosort option.
	return `${Completions.register(shell, "boathook").replace(" -o nosort", "")}\n`;
}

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
	const shell = process.env.COMPLETE;
	if (!isShell(shell) || argv[0] !== "--") return false;

	const words = argv.slice(1);
	const configuredIndex = process.env._COMPLETE_INDEX;
	const index =
		configuredIndex === undefined ? words.length - 1 : Number(configuredIndex);
	if (!Number.isSafeInteger(index) || index < 1 || index > words.length)
		return true;
	const current = words[index] ?? "";
	const previous = words.slice(1, index);
	const end = globalArgsEnd(previous);
	if (end > previous.length) return true;
	let target: ReturnType<typeof parseArgs>;
	try {
		target = parseArgs(previous);
	} catch {
		return true;
	}
	const path = previous.slice(end);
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
	const candidates = current.startsWith("-")
		? active.flags.map((value) => ({ value }))
		: [
				...[...active.children].map(([value, child]) => ({
					value,
					description: child.description,
				})),
				...(matched === path.length
					? (active.firstArgumentValues ?? [])
					: []
				).map((value) => ({ value })),
			];
	process.stdout.write(
		Completions.format(
			shell,
			candidates.filter(({ value }) => value.startsWith(current)),
		),
	);
	return true;
}
