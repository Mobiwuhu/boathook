# boathook plugins

## Write a plugin

Default-export a definition created with `definePlugin()` from `@boathook/plugin-sdk`. The SDK supplies the plugin API version. The `name` is the ID used in startup JSON and CLI calls. Use a qualified ID such as `team.page-info` when publishing a third-party plugin.

```ts
import { defineCommand, definePlugin } from "@boathook/plugin-sdk";

export default definePlugin({
  name: "page-info",
  version: "0.1.0",
  commands: [
    defineCommand({
      name: "title",
      summary: "Read the active tab title",
      scope: "page",
      run: ({ page }) => page.title(),
    }),
  ],
});
```

A session can load a local plugin by entry. Relative entries resolve from the working directory that supplied the startup JSON.

```bash
boathook start qa --url https://example.com \
  --config-json '{"plugins":[{"id":"page-info","entry":"./page-info.ts"}]}'
boathook --json --session qa plugin page-info title
```

## Package and discover commands

Generate `boathook.plugin.json` from the same plugin entry at build time. Include it at the npm package root alongside the files needed by the package entry.

```ts
import { describePlugin, pluginManifestFile } from "@boathook/plugin-sdk/manifest";
import plugin from "./page-info.ts";

await Bun.write(pluginManifestFile, JSON.stringify(describePlugin(plugin), null, 2));
```

`boathook plugin install SPEC` reads the package manifest. The install index lets `boathook plugin ID help` work offline. The host verifies the manifest against the plugin's exported commands during session preflight. If they differ, regenerate the manifest from the built entry, repack, and reinstall.

A different package source claiming an existing ID causes `PLUGIN_ID_CONFLICT`. Distribute an updated version of the same package from the same source to upgrade it. Saved sessions keep their chosen package, including stopped sessions and disabled plugins. Boathook reclaims superseded installations once the catalog and saved sessions no longer reference them.

Use `boathook start qa --plugin ID` to select an installed plugin. You can repeat `--plugin`. `boathook --session qa plugin enable ID` and `plugin disable ID` update the saved selection and reopen a running session. Disabled plugins retain their saved options. `boathook --json --session qa --llms-full` describes commands registered in the running session.

## Command targets and hooks

Declare `scope: "page"` for a `run` that needs the selected `Page`. Use `scope: "session"` for commands that work without a tab. `defineCommand()` uses the same argument and flag schemas for parsing and generated help. Place host options before `plugin` and plugin flags after the complete command path.

Import `callerPath` from `@boathook/plugin-sdk` for file arguments. For example, `flags: z.object({ outputFile: callerPath() })` lets the user pass `--output-file ./report.json`. The CLI resolves it against the directory where the command was invoked, and the handler receives the absolute path in `input.options.outputFile`. Use the same marker in `args` for a positional file or `z.array(callerPath())` for a list. Keep `z.string()` for values such as URLs, project identifiers and labels.

A configuration command uses `configure({ input, storedOptions })` and returns `{ options, data }`. `storedOptions` and the returned `options` follow the input shape of the plugin options schema. The host validates and parses the new options, calls `updateOptions`, then saves them. `updateOptions` returns an undo function for a failed save. Runtime hooks receive parsed options.

Each hook receives one object. `prepareContext({ context, options, capabilities })` prepares browser-wide state before navigation. `preparePage({ page, options, capabilities })` prepares a managed tab. `beforeCommand` and `afterCommand` observe the page-command path. A handler can use `executionDeadline` with `performance.now()` to check its remaining time.

The host supplies `capabilities.networkRules` when it can install the caller’s HTTP and WebSocket rules. `capabilities.networkObservation` provides on-the-wire request observation when available. Check each before using it. Throw `CommandError` to return a stable error code and exit status.

Plugin API version 3 passes JSON values directly to the host and command hooks. `defineCommand()` wraps the return value as JSON. A low-level handler can return `{ ok: true, data: text }` for display text or use `pluginResponse(value)` for JSON. `afterCommand` can check `response.format === "json"` on a successful result to read a JSON value. Return values must be JSON-serializable.

Rebuild and reinstall packages with the matching SDK. Regenerate the package manifest from the built entry. Run `boathook restart NAME --config-json JSON` with the session's startup JSON to resolve the newly installed entries and keep using the session's profile.
