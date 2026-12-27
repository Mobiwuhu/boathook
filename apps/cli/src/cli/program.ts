import { t } from "@boathook/i18n";
import { z } from "zod";
import { batchCommand } from "./batch.ts";
import { local } from "./local.ts";
import { completionFlag, completionShell, shells } from "./options.ts";
import { writeResult } from "./output.ts";
import { formatVersion } from "./version.ts";

// Execution can stop at the selected family. Discovery always lists both.
export function createProgram(json: boolean, root?: string) {
	const terminal = [
		batchCommand(json),
		local("version", {
			description: t("cli.program.viewVersion"),
			run() {
				const version = formatVersion();
				writeResult("version", { version }, { json, text: version });
			},
		}),
		local("completions", {
			description: t("cli.program.generateShellCompletionScript"),
			usage: t("cli.program.completionsBashZshFish"),
			args: z.object({ shell: completionShell.default("bash") }),
			run({ args }) {
				const script = shells[args.shell].generateScript("boathook", [
					completionFlag,
					args.shell,
				]);
				writeResult(
					"completions",
					{ script },
					{ json, text: script.trimEnd() },
				);
			},
		}),
	];
	if (terminal.some((command) => command.name === root)) return terminal;
	const { managementCommands } =
		require("./management.ts") as typeof import("./management.ts");
	return [...terminal, ...managementCommands(json)];
}
