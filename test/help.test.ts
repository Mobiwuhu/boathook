import { expect, test } from "bun:test";
import { BUILTIN_COMMANDS, commandDescriptions } from "@boathook/core";

test("each daemon command advertises its input and help", () => {
	expect(commandDescriptions.map(({ name }) => name).sort()).toEqual(
		[...BUILTIN_COMMANDS].sort(),
	);
	for (const { description, usage, scope, schema } of commandDescriptions) {
		expect(description.length).toBeGreaterThan(0);
		expect(usage.length).toBeGreaterThan(0);
		expect(["page", "session"]).toContain(scope);
		expect(schema.args.type).toBe("object");
		expect(schema.options.type).toBe("object");
	}
});

test("snapshot advertises its two short boolean flags", () => {
	const snapshot = commandDescriptions.find(({ name }) => name === "snapshot");
	expect(snapshot?.flags).toEqual(["-i", "-f"]);
	expect(snapshot?.schema.options.properties).toMatchObject({
		"-i": { type: "boolean" },
		"-f": { type: "boolean" },
	});
});

test("tab help and schema come from its session actions", () => {
	const tab = commandDescriptions.find(({ name }) => name === "tab");
	expect(tab?.scope).toBe("session");
	expect(tab?.subcommands).toEqual(["list", "new", "switch", "close"]);
	expect(tab?.schema.args.properties).toMatchObject({
		action: { enum: tab?.subcommands },
	});
	for (const action of tab?.subcommands ?? [])
		expect(tab?.usage).toContain(`tab ${action}`);
});
