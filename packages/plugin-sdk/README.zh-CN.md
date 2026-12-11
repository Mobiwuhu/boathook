# @boathook/plugin-sdk

[English](README.md) · 简体中文

为 boathook 浏览器自动化 CLI 编写 TypeScript 插件。插件可以为选中的 Chrome 标签页增加命令，也可以通过生命周期钩子在页面导航前准备浏览器环境。

## 快速上手

在你的插件项目里安装 SDK。

```bash
bun add @boathook/plugin-sdk
```

将下面的插件保存为项目中的 `page-info.ts`。`capture` 命令保存截图，并返回当前标签页的标题。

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

确认 `boathook` 已在 PATH 中，然后在项目目录运行下面的命令。JSON 回执中的 `data.title` 是页面标题，`attachments` 包含截图。

```bash
boathook start page-info-demo --url https://example.com \
  --config-json '{"plugins":[{"id":"page-info","entry":"./page-info.ts"}]}'
boathook --json --session page-info-demo plugin page-info capture
```

## 插件接口

- 用 `definePlugin()` 默认导出插件，声明唯一的 `name` 和包的 `version`。SDK 会填入插件 API 版本。
- 用 `defineCommand()` 声明命令、参数与选项的 schema，以及处理函数。boathook 用同一份声明生成命令帮助并校验输入。
- `scope: "page"` 接收绑定到选中标签页的 `PluginPage`。同一页的命令按序执行，不同页的命令可以并行。`PluginPage` 提供脚本执行、截图和键鼠输入。页面命令钩子也使用这个对象，每次调用独立取得一份解析后的插件选项。选项值需支持 `structuredClone`，页内缓存可用 `PluginPage` 作为 `WeakMap` 的键。
- `scope: "session"` 在会话内独占执行，可读取浏览器上下文、插件共享状态及会话能力。如果还需要选中标签页的原始 Playwright `Page`，声明 `target: "page"`。调用时可用 `--space` 或 `--tab` 选定目标。
- 在文件参数或选项上使用 `callerPath()`，在文件列表上使用 `z.array(callerPath())`。CLI 按调用时的工作目录解析相对路径，处理函数收到绝对路径。
- 写完文件后调用 `attach()`。处理函数返回结果或抛出异常时，已登记的附件都会随回执传出。保留文件供回执与报告的使用者读取。
- 自定义 Flow 报告器改为读取每个步骤的 `result.attachments`，替换原来的 `result.screenshotPath`。
- `defineCommand()` 会将返回值包装为 JSON 回执。直接编写 handler 时，普通文本用 `{ ok: true, data: text }`，JSON 用 `pluginResponse(value)`。`afterCommand` 可从成功回执的 `format` 读取类型。
- 用 `prepareContext` 在会话范围内准备浏览器，或用 `preparePage` 在各受管标签页导航前完成设置。
- 命令超时或会话关闭时，用上下文中的 `signal` 取消操作并完成清理。
- 抛出 `CommandError`，为调用方提供稳定的错误码和可读的错误信息。

插件 API 4 引入 `PluginPage`。升级时，用声明 API 4 的 SDK 重新构建插件。分发时在 npm 包根目录放入入口和 `boathook.plugin.json`，用 `@boathook/plugin-sdk/manifest` 的 `describePlugin(plugin)` 生成清单。用户可用 `boathook plugin install PACKAGE` 安装，再按 ID 在会话中启用。

## 许可证

[MIT](https://spdx.org/licenses/MIT.html)
