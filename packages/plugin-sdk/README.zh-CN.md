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
- 在文件参数或选项上使用 `callerPath()`，在文件列表上使用 `z.array(callerPath())`。CLI 按调用时的工作目录解析相对路径，处理函数收到绝对路径。
- 写完文件后调用 `attach()`。处理函数返回结果或抛出异常时，已登记的附件都会随回执传出。保留文件供回执与报告的使用者读取。
- 自定义 Flow 报告器改为读取每个步骤的 `result.attachments`，替换原来的 `result.screenshotPath`。
- 插件 API v3 直接传递 JSON 值。`defineCommand()` 会包装返回值。直接编写 handler 时，普通文本用 `{ ok: true, data: text }`，JSON 用 `pluginResponse(value)`。`afterCommand` 可从成功回执的 `format` 读取类型。
- 用 `prepareContext` 在会话范围内准备浏览器，或用 `preparePage` 在各受管标签页导航前完成设置。
- 抛出 `CommandError`，为调用方提供稳定的错误码和可读的错误信息。

分发插件时，随 npm 包交付入口，并在包根目录放入 `boathook.plugin.json`。构建时用 `@boathook/plugin-sdk/manifest` 的 `describePlugin(plugin)` 生成清单。用户可用 `boathook plugin install PACKAGE` 安装，再按 ID 在会话中启用。

## 许可证

[MIT](https://spdx.org/licenses/MIT.html)
