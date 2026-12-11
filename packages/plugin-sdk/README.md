# @boathook/plugin-sdk

English · [简体中文](README.zh-CN.md) · [简体中文（包内文件）](https://unpkg.com/@boathook/plugin-sdk/README.zh-CN.md)

Write TypeScript plugins for the boathook browser automation CLI. A plugin can add commands that operate on the selected Chrome tab and use lifecycle hooks to prepare the browser before navigation.

## Quick start

Add the SDK to your plugin project.

```bash
bun add @boathook/plugin-sdk
```

Save this plugin as `page-info.ts` in your project. The `capture` command saves a screenshot and returns the active tab's title.

```ts
import { defineCommand, definePlugin } from "@boathook/plugin-sdk";

export default definePlugin({
  name: "page-info",
  version: "0.1.0",
  commands: [
    defineCommand({
      name: "capture",
      summary: "Capture the active tab",
      scope: "page",
      async run({ page, attach }) {
        const path = "page-info.png";
        await page.screenshot({ path });
        attach({ name: "Page screenshot", path, contentType: "image/png" });
        return { title: await page.title() };
      },
    }),
  ],
});
```

With the boathook CLI on your PATH, run these commands from the project directory. The JSON receipt contains the page title in `data.title` and the screenshot in `attachments`.

```bash
boathook start page-info-demo --url https://example.com \
  --config-json '{"plugins":[{"id":"page-info","entry":"./page-info.ts"}]}'
boathook --json --session page-info-demo plugin page-info capture
```

## Plugin API

- Default-export `definePlugin()` with a unique `name` and package `version`. The helper supplies the plugin API version.
- Use `defineCommand()` to declare a command, its argument and option schemas, and its handler. boathook uses the same declarations for CLI help and validation.
- A `scope: "page"` handler operates on a `PluginPage` bound to the selected tab. Page commands run in order on one tab and can run concurrently across tabs. The facade provides evaluation, screenshots, mouse and keyboard input. Page command hooks receive the same facade and each invocation receives its own snapshot of parsed plugin options. Use structured-cloneable values in those options and use the facade as a `WeakMap` key for per-tab plugin state.
- A `scope: "session"` handler runs exclusively and can use the browser context, shared plugin state and session capabilities. Add `target: "page"` when the handler also needs the raw Playwright page for the selected tab. The caller can select that tab with `--space` or `--tab`.
- Use `callerPath()` for file arguments and options that handlers should receive as absolute paths relative to the invoking CLI's working directory. Mark list items with `z.array(callerPath())`.
- Call `attach()` after writing a file. Receipts include registered attachments when the handler returns or throws. Keep the file available for consumers of the receipt and report.
- Update custom Flow reporters to read each step's `result.attachments` in place of `result.screenshotPath`.
- Use `prepareContext` for session-wide setup or `preparePage` to prepare each managed tab before navigation.
- Use the command context's `signal` to cancel work and finish cleanup when a command times out or the session shuts down.
- Throw a `CommandError` to give callers a stable error code and a readable message.

Plugin API 4 introduces the `PluginPage` context. Rebuild plugin packages with an SDK that declares API 4. Include the plugin entry and `boathook.plugin.json` at the package root. Generate the manifest at build time with `describePlugin(plugin)` from `@boathook/plugin-sdk/manifest`. Users can install with `boathook plugin install PACKAGE` and enable by ID in a session.

## License

[MIT](https://spdx.org/licenses/MIT.html)
