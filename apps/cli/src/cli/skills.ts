import { createHash, randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDirectory, stateRoot } from "@boathook/core";
import { z } from "incur";
import pkg from "../../package.json";
import { local } from "./local.ts";
import { writeResult } from "./output.ts";

const skill = {
	name: "core",
	description: "Start a session, inspect a page, and run reusable checks",
	version: pkg.version,
};
const skillName = z.object({ name: z.literal("core") });
const coreSkill = [
	"---",
	`name: ${skill.name}`,
	`description: ${skill.description}`,
	"---",
	"",
	"# boathook core",
	"",
	`These examples use boathook ${skill.version}.`,
	"",
	"## Open and inspect a page",
	"",
	"The named session keeps Chrome running between commands. Use the session's snapshot for references to the current document.",
	"",
	"```sh",
	"boathook session start qa --url https://example.com",
	"boathook --session qa snapshot",
	"boathook --json --content-boundaries --session qa text",
	"boathook --session qa --max-output 100 text",
	"```",
	"",
	"If a receipt has more text, use its output read command to retrieve the stored response without rerunning the browser command.",
	"",
	"## Validate a flow and finish the session",
	"",
	"Start the session from a project directory to find flows in that project's flows/ directory. The smoke template accepts a URL and expected text.",
	"",
	"```sh",
	"boathook --session qa flow init smoke",
	"boathook --session qa flow list",
	"boathook --session qa flow run smoke --var url=https://example.com --var expected_text=Example --dry-run",
	"boathook session status qa",
	"boathook session stop qa",
	"```",
	"",
	"Run boathook help COMMAND for usage or boathook --json --llms-full for the command catalog.",
].join("\n");

async function skillDirectory() {
	const digest = createHash("sha256").update(coreSkill).digest("hex");
	const cache = ensurePrivateDirectory(
		join(ensurePrivateDirectory(stateRoot()), "skills"),
	);
	const release = ensurePrivateDirectory(join(cache, digest));
	const dir = ensurePrivateDirectory(join(release, skill.name));
	const staging = join(dir, `.skill-${randomUUID()}`);
	try {
		await writeFile(staging, `${coreSkill}\n`, { flag: "wx", mode: 0o600 });
		await rename(staging, join(dir, "SKILL.md"));
	} finally {
		await rm(staging, { force: true });
	}
	return dir;
}

export function createSkillsProgram(json: boolean) {
	return [
		local("skills list", {
			description: "List bundled guides for this version",
			run() {
				writeResult("skills list", [skill], {
					json,
					text: `${skill.name}\t${skill.description}`,
				});
			},
		}),
		local("skills get", {
			description: "Print the bundled core guide offline",
			args: skillName,
			run() {
				writeResult(
					"skills get",
					{ ...skill, markdown: coreSkill },
					{ json, text: coreSkill },
				);
			},
		}),
		local("skills path", {
			description: "Materialize the bundled core guide and print its directory",
			args: skillName,
			async run() {
				const path = await skillDirectory();
				writeResult("skills path", { ...skill, path }, { json, text: path });
			},
		}),
	];
}
