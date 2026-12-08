import { Completions } from "incur";
import {
	type CommandDescription,
	commandFlags,
	describeCommands,
} from "./cli/discovery.ts";
import { globalFlags } from "./cli/options.ts";
import { globalArgsEnd, parseArgs } from "./cli/parse.ts";
import { createProgram } from "./cli/program.ts";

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
	children: Map<string, CompletionNode>;
};

function node(): CompletionNode {
	return { flags: [], children: new Map() };
}

function completionTree(descriptions: CommandDescription[]) {
	const root = node();
	root.flags = globalFlags;
	for (const command of descriptions) {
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
		for (const subcommand of command.subcommands ?? []) {
			if (!parent.children.has(subcommand))
				parent.children.set(subcommand, { ...node(), flags: parent.flags });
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
	const session =
		path[0] === "plugin"
			? (target.session ?? process.env.BOATHOOK_SESSION)
			: undefined;
	const program = createProgram(false, []);
	// Incur reads COMPLETE even when serve receives explicit argv.
	delete process.env.COMPLETE;
	let commands: CommandDescription[];
	try {
		commands = await describeCommands(program, { session, timeout: 150 }).catch(
			() => describeCommands(program),
		);
	} finally {
		process.env.COMPLETE = shell;
	}
	let active = completionTree(commands);
	for (const token of path) {
		const child = active.children.get(token);
		if (!child) break;
		active = child;
	}
	const candidates = current.startsWith("-")
		? active.flags.map((value) => ({ value }))
		: [...active.children].map(([value, child]) => ({
				value,
				description: child.description,
			}));
	process.stdout.write(
		Completions.format(
			shell,
			candidates.filter(({ value }) => value.startsWith(current)),
		),
	);
	return true;
}
