import { expect, test } from "bun:test";
import { BUILTIN_COMMANDS, commandDescriptions } from "@boathook/core";
import { indexCommands } from "@boathook/plugin-sdk";
import {
	commandHelp,
	describeCommands,
	flattenCommands,
	helpFor,
} from "../apps/cli/src/cli/discovery.ts";

test("all groups and actions publish the global JSON switch before the command", async () => {
	const commands = await describeCommands();
	for (const item of flattenCommands(commands)) {
		if ("plugin" in item) continue;
		const [headline] = item.usage?.split("\n") ?? [];
		expect(headline, item.name).toMatch(
			/^boathook (?:\[--observe\] )?\[--json\] /,
		);
		expect(headline?.match(/\[--json\]/g)).toHaveLength(1);
		expect(commandHelp(item)).toContain(headline ?? "");
		expect(item.flags ?? []).not.toContain("--json");
		const { matches } = helpFor(commands, "help", item.name.split(" "));
		expect(matches.find(({ name }) => name === item.name)?.usage).toBe(
			item.usage,
		);
	}
});

test("help explains flags mentioned in the synopsis and does not repeat hand-written help", () => {
	const help = new Map(
		commandDescriptions.map((command) => [command.name, commandHelp(command)]),
	);
	expect(help.get("snapshot")).toContain(
		"-i, --interactive   Keep interactive elements",
	);
	expect(help.get("snapshot")).toContain("-d, --depth N");
	expect(help.get("goto")).toContain(
		"--preset  Use the mobile, tablet, or desktop preset",
	);
	expect(help.get("goto")).toContain(
		"--viewport  Set viewport before navigating (e.g. 320x568)",
	);
	expect(help.get("hover")?.match(/^\s*--duration\b/gm)).toHaveLength(1);
});

test("each daemon command advertises its input and help", () => {
	expect(commandDescriptions.map(({ name }) => name).sort()).toEqual(
		[...BUILTIN_COMMANDS].sort(),
	);
	const remaining = [...commandDescriptions];
	for (const { description, usage, scope, schema, actions } of remaining) {
		expect(description.length).toBeGreaterThan(0);
		expect(usage.length).toBeGreaterThan(0);
		if (actions) {
			expect(scope).toBeUndefined();
			remaining.push(...Object.values(actions));
		} else expect(["page", "session", "inspect"]).toContain(scope ?? "");
		expect(schema.args.type).toBe("object");
		expect(schema.options.type).toBe("object");
	}
});

test("snapshot advertises the same inputs through long and short flags", () => {
	const snapshot = commandDescriptions.find(({ name }) => name === "snapshot");
	expect(snapshot?.flags).toEqual([
		"-i",
		"--interactive",
		"-s",
		"--selector",
		"-d",
		"--depth",
		"-c",
		"--compact",
		"-u",
		"--urls",
		"--text",
		"--regex",
		"--max-results",
		"--since",
		"--delta",
	]);
	expect(snapshot?.schema.options.properties).toMatchObject({
		"-i": { type: "boolean" },
		"--interactive": { type: "boolean" },
		"--selector": { type: "string" },
		"--depth": { type: "string" },
		"--text": { type: "string" },
		"--regex": { type: "string" },
		"--max-results": { type: "string" },
		"--since": { type: "string" },
		"--delta": { type: "boolean" },
	});
});

test("tab help and schema come from its session actions", () => {
	const tab = commandDescriptions.find(({ name }) => name === "tab");
	expect(tab?.scope).toBeUndefined();
	expect(tab?.actions?.new?.scope).toBe("session");
	expect(tab?.subcommands).toEqual([
		"list",
		"keep",
		"new",
		"rename",
		"switch",
		"close",
	]);
	expect(tab?.schema.args.properties).toMatchObject({
		action: { enum: tab?.subcommands },
	});
	for (const action of tab?.subcommands ?? [])
		expect(tab?.usage).toContain(`tab ${action}`);
});

test("every published action has exact help, input schema and flags", async () => {
	const commands = await describeCommands();
	expect(new Set(commands.map((c) => c.name)).size).toBe(commands.length);
	for (const parent of commands) {
		for (const action of parent.subcommands ?? []) {
			const path = [parent.name, action];
			const query = helpFor(commands, "help", path);
			expect(query).toEqual(helpFor(commands, parent.name, [action, "--help"]));
			expect(query.matches).toHaveLength(1);
			const leaf = query.matches[0];
			expect(leaf?.name).toBe(path.join(" "));
			expect(leaf?.usage).toContain(path.join(" "));
			expect(leaf?.flags).toEqual(
				Object.keys(leaf?.schema?.options?.properties ?? {}),
			);
		}
	}
	expect(helpFor(commands, "help", ["tab", "list"]).matches[0]?.flags).toEqual(
		[],
	);
	expect(helpFor(commands, "help", ["tab", "new"]).matches[0]?.flags).toEqual([
		"--name",
	]);
	expect(
		helpFor(commands, "help", ["trace", "stop"]).matches[0]?.flags,
	).toEqual(["--out"]);
});

test("DOM reader and find help advertise the streamlined commands", async () => {
	const commands = await describeCommands();
	const lookup = new Map(commands.map((item) => [item.name, item]));
	const topLevel = [
		["text", ["target"], [], "text [selector|@ref]"],
		["html", ["target"], ["--inner"], "html [selector|@ref] [--inner]"],
		["attr", ["target", "attribute"], [], "attr <selector|@ref> [attribute]"],
	] as const;
	for (const [name, args, flags, usage] of topLevel) {
		const command = lookup.get(name);
		expect(command?.usage).toContain(usage);
		expect(Object.keys(command?.schema?.args?.properties ?? {})).toEqual([
			...args,
		]);
		expect(command?.flags).toEqual([...flags]);
	}
	expect(lookup.has("highlight")).toBe(false);
	expect(lookup.get("get")?.subcommands).toEqual(["value", "box", "styles"]);
	expect(lookup.get("find")?.subcommands).toEqual([
		"role",
		"text",
		"label",
		"testid",
		"nth",
	]);
	expect(
		helpFor(commands, "help", ["find", "testid"]).matches[0]?.flags,
	).toEqual([]);
});

test("every public executable is unique and never a parent of another command", async () => {
	const commands = await describeCommands();
	const leaves = flattenCommands(commands, true);
	const paths = indexCommands(leaves);
	expect(paths.size).toBe(leaves.length);
	expect(paths.has("plugin")).toBe(false);
	expect(paths.get("plugin install")?.schema?.args?.required).toEqual([
		"source",
	]);
	for (const key of ["plugin enable", "plugin disable"]) {
		expect(paths.get(key)?.schema?.args?.required).toEqual(["id"]);
		expect(paths.get(key)?.scope).toBe("session");
	}
	expect(paths.get("config inspect")?.scope).toBe("session");
	for (const [name, required] of [
		["config global show", []],
		["config global get", []],
		["config global set", []],
		["config global unset", []],
		["config global export", ["out"]],
		["config global apply", ["ifRevision"]],
	] as const) {
		const command = paths.get(name);
		expect(command?.scope).toBeUndefined();
		expect(command?.schema?.options?.required ?? []).toEqual([...required]);
		expect(command?.usage).toContain(name);
		expect(command?.usage).not.toContain("--global");
	}
	for (const name of ["config validate", "config global apply"]) {
		const command = paths.get(name);
		expect(command?.schema?.args?.required).toEqual(["file"]);
		expect(command?.flags).not.toContain("--config");
		expect(command?.usage).toContain(`${name} FILE|-`);
	}
	for (const name of ["tab list", "trace status"])
		expect(paths.get(name)?.scope).toBe("inspect");
});

test("page selection is independent of session admission", () => {
	const leaves = new Map(
		flattenCommands(commandDescriptions, true).map((leaf) => [leaf.name, leaf]),
	);
	for (const name of [
		"clipboard copy",
		"clipboard paste",
		"storage local set",
		"storage local clear",
		"run-code",
	])
		expect(leaves.get(name), name).toMatchObject({
			scope: "session",
			target: "page",
		});
	expect(leaves.get("storage session set")).toMatchObject({
		scope: "page",
		target: "page",
	});
	expect(leaves.get("reload")).toMatchObject({
		scope: "page",
		target: "page",
		sessionWhen: "hard",
	});
	expect(leaves.get("seo")).toMatchObject({
		scope: "page",
		sessionWhen: "url",
		target: { field: "url", present: "session", absent: "page" },
	});
	expect(leaves.get("responsive")).toMatchObject({
		scope: "session",
		target: { field: "url", present: "session", absent: "page" },
	});
	expect(leaves.get("clipboard read")).toMatchObject({
		scope: "session",
		target: { field: "system", present: "page", absent: "inventory" },
	});
	expect(leaves.get("tab switch")).toMatchObject({
		scope: "session",
		target: "required",
	});
	expect(leaves.get("offline on")).toMatchObject({
		scope: "session",
		target: "session",
	});
	expect(leaves.get("video status")).toMatchObject({
		scope: "inspect",
		target: "inventory",
	});
});
