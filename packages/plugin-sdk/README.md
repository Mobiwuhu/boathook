# @boathook/plugin-sdk

English · [简体中文](README.zh-CN.md) · [简体中文（包内文件）](https://unpkg.com/@boathook/plugin-sdk/README.zh-CN.md)

Write TypeScript plugins for the boathook browser automation CLI. A plugin can add commands that operate on the selected Chrome tab and use lifecycle hooks to prepare the browser before navigation.

## Quick start

Add the SDK to your plugin project.

```bash
bun add @boathook/plugin-sdk
```

Save this plugin as `page-info.ts` in your project. The `title` command reads the active tab's title.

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
      run: async ({ page }) => ({ title: await page.title() }),
    }),
  ],
});
```

With the boathook CLI on your PATH, run these commands from the project directory. The JSON receipt contains the page title in `data.title`.

```bash
boathook start page-info-demo --url https://example.com \
  --config-json '{"plugins":[{"id":"page-info","entry":"./page-info.ts"}]}'
boathook --json --session page-info-demo plugin page-info title
```

## Plugin API

- Default-export `definePlugin()` with a unique `name` and package `version`. The helper supplies the plugin API version.
- Use `defineCommand()` to declare a command, its argument and option schemas, and its handler. boathook uses the same declarations for CLI help and validation.
- Use `callerPath()` for file arguments and options that handlers should receive as absolute paths relative to the invoking CLI's working directory. Mark list items with `z.array(callerPath())`.
- Use `prepareContext` for session-wide setup or `preparePage` to prepare each managed tab before navigation.
- Use the command context's `signal` to cancel work and finish cleanup when a command times out or the session shuts down.
- Throw a `CommandError` to give callers a stable error code and a readable message.

Include the plugin entry and `boathook.plugin.json` at the package root. Generate the manifest at build time with `describePlugin(plugin)` from `@boathook/plugin-sdk/manifest`. Users can install with `boathook plugin install PACKAGE` and enable by ID in a session.

## License

[MIT](https://spdx.org/licenses/MIT.html)
