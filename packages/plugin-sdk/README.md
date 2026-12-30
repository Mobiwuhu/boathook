# @boathook/plugin-sdk

English · [简体中文](README.zh-CN.md) · [简体中文（包内文件）](https://unpkg.com/@boathook/plugin-sdk/README.zh-CN.md)

Write TypeScript plugins for the boathook browser automation CLI. A plugin can add commands that operate on the selected Chrome tab and use lifecycle hooks to prepare the browser before navigation.

## Quick start

Add the SDK to your plugin project.

```bash
bun add @boathook/plugin-sdk zod@4
```

Save this plugin as `page-info.ts` in your project. The `capture` command saves a screenshot and returns the active tab's title.

```ts
import { callerPath, definePlugin, getLanguage, pluginResponse } from "@boathook/plugin-sdk";
import { z } from "zod";

const screenshotLabel = { en: "Page screenshot", "zh-CN": "页面截图" };

export default definePlugin({
  name: "page-info",
  version: "0.1.0",
  create({ command }) {
    return {
      commands: [
        command.page({
          name: "capture",
          summary: "Capture the selected tab",
          args: z.object({ path: callerPath() }),
          flags: z.object({ fullPage: z.boolean().default(false) }),
          async run({ page, input }) {
            const { path, fullPage } = input;
            await page.screenshot({ path, fullPage });
            return pluginResponse({ title: await page.title() }, [
              { name: screenshotLabel[getLanguage()], path, contentType: "image/png" },
            ]);
          },
        }),
      ],
    };
  },
});
```

With the boathook CLI on your PATH, run these commands from the project directory. The JSON receipt contains the page title in `data.title` and the screenshot in `attachments`.

```bash
boathook session start page-info-demo --url https://example.com --config - <<'JSON'
{"plugins":[{"id":"page-info","entry":"./page-info.ts"}]}
JSON
boathook --json --session page-info-demo plugin page-info capture ./page-info.png --full-page
```

## Plugin API

Use the SDK’s `PluginPage`, `PluginHandle` and `PluginElement` for page commands. The host adapts them to the browser driver. For native operations, `prepareContext` provides `context` and `preparePage` provides `rawPage`. Those native types follow the installed Patchright version.

A command callback loses its page access when its invocation ends. A listener installed on a native object by a trusted setup hook can still dispatch input independently of the command queue. Limit those listeners to observation and release them with `onDispose`. Keep writes within a command invocation.

`create({ command })` runs synchronously once for this plugin in each running session. Keep shared state in its closure. Packaging calls the same factory to discover commands. Browser setup belongs in lifecycle hooks.

- `command.page({ name, summary, args, flags, run })` gives `run` a `{ page, input, execution }` object. boathook binds the tab after earlier exclusive session operations finish. The same tab runs commands in order through cleanup. Different tabs can run commands concurrently.
- On a managed page, `page.evaluate(fn, arg, isolatedContext?)` and `page.evaluateHandle(fn, arg, isolatedContext?)` run in an isolated world by default. Pass `false` as the third argument to access JavaScript globals defined by the site. The `rawPage` in `preparePage` follows the driver’s native API.
- `command.inspect({ name, summary, args, flags, run })` receives `input`, `execution` and an isolated `config.current` snapshot. It cannot change configuration or access a page. Inspections respect session ordering and leave `LAST USED` unchanged.
- `command.session({ name, summary, args, flags, run })` gives `run` a `{ config, input, execution }` object. It runs exclusively in the session and works with any number of tabs. `config.current` is the committed configuration with schema defaults. Return `config.change(saved => ({ options, data }))` to submit new options and success data.
- `input` combines the parsed fields from `args` and `flags`. Give each field a unique name. `callerPath()` resolves a file path relative to the invoking CLI. Use `z.array(callerPath())` for lists.
- `execution.signal` signals cancellation. Use `execution.remainingMs()` to budget downstream operations. Return data directly or use `pluginResponse(data, attachments)` to include files. Throw `CommandError(code, message, exitCode, attachments)` for a structured failure. The CLI keeps returned values under `data` with top-level `kind: "result"`. Returning `false` or `{ "ok": false }` succeeds. A thrown failure needs a nonempty code and message. The CLI preserves integer exit codes from 1 to 255 and uses 1 for invalid failure codes.

The host gives each command a native `AbortSignal`. It catches throws and rejected promises from listeners registered directly on `execution.signal`. Plugins share the daemon process. Handle errors in timers, detached tasks and listeners on signals you create yourself. A synchronous loop in a plugin can block the daemon.

## Plugin language

Call `getLanguage()` inside `run` or a validation callback to select a message from your plugin’s catalog. It returns `en` (the default) or `zh-CN`. Changes to the global `language` setting take effect on the next command. Avoid caching the language in `create()`, which runs once per instance. Keep command names, error codes and JSON keys stable.

For Chinese command help, ship `boathook.plugin.zh-CN.json` beside the plugin entry file. Match the plugin ID, version, API version and command paths in the English manifest. Commands without a translation keep their English help.

## Lifecycle

- `prepareContext({ context, options, url, capabilities, onDispose })` receives the Playwright BrowserContext before boathook navigates. Register routes here to cover popups' first requests. `capabilities.networkRules` provides the session's rule interface for this plugin when available.
- `preparePage({ page, rawPage, onDispose })` prepares a managed tab. Use `rawPage` for observation and the stable `page` handle as the key for per-tab state. Register resource cleanup with `onDispose`. Page resources release on closure or failed preparation. Context resources release before Chrome closes.
- `applyOptions({ previous, next, execution, onRollback })` applies validated options to live resources. Register undo callbacks with `onRollback`. boathook waits for in-flight page preparation, applies the options, and saves them. On failure it runs undo callbacks in reverse order. Pages opened during the update prepare against the final configuration.

## Packaging

Build with plugin API 6. Include the entry and `boathook.plugin.json` in the npm package. Generate the manifest with `describePlugin(plugin)` from `@boathook/plugin-sdk/manifest`. Users can run `boathook plugin install PACKAGE` and read the command and startup configuration schemas with `boathook --json help plugin ID`.

## License

[MIT](https://spdx.org/licenses/MIT.html)
