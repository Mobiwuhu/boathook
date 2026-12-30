# @boathook/plugin-sdk

[English](README.md) · 简体中文

为 boathook 浏览器自动化 CLI 编写 TypeScript 插件。插件可以为选中的 Chrome 标签页增加命令，也可以通过生命周期钩子在页面导航前准备浏览器环境。

## 快速上手

在你的插件项目里安装 SDK。

```bash
bun add @boathook/plugin-sdk zod@4
```

将下面的插件保存为项目中的 `page-info.ts`。`capture` 命令保存截图，并返回当前标签页的标题。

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

确认 `boathook` 已在 PATH 中，然后在项目目录运行下面的命令。JSON 回执中的 `data.title` 是页面标题，`attachments` 包含截图。

```bash
boathook session start page-info-demo --url https://example.com --config - <<'JSON'
{"plugins":[{"id":"page-info","entry":"./page-info.ts"}]}
JSON
boathook --json --session page-info-demo plugin page-info capture ./page-info.png --full-page
```

## 插件接口

普通页面命令使用 SDK 定义的 `PluginPage`、`PluginHandle` 和 `PluginElement`。宿主负责适配底层驱动。只有确实需要原生能力时，才在 `prepareContext` 中直接使用 `context`，或在 `preparePage` 中使用 `rawPage`。这些原生接口的类型随 Patchright 版本变化。

命令结束后，命令回调随之失去页面操作权限。受信初始化钩子安装在原生对象上的监听器仍能在命令队列之外独立派发输入。建议只用这些监听器观察页面，用 `onDispose` 释放监听器。写入操作放在命令调用内。

`create({ command })` 是同步工厂。每个运行中的会话为本插件调用一次，共享状态保存在闭包中。打包也会调用工厂收集命令声明，浏览器初始化放在生命周期钩子里。

- `command.page({ name, summary, args, flags, run })` 将 `{ page, input, execution }` 交给 `run`。boathook 在前面的会话独占操作结束后绑定标签页。同一页按序执行至清理结束，不同页可以并行。
- 受管页的 `page.evaluate(fn, arg, isolatedContext?)` 和 `page.evaluateHandle(fn, arg, isolatedContext?)` 默认在隔离环境执行。要访问网站脚本定义的全局变量，将第三个参数设为 `false`。`preparePage` 中的 `rawPage` 遵循驱动原生接口。
- `command.inspect({ name, summary, args, flags, run })` 只提供 `input`、`execution` 和 `config.current` 副本。检查按会话顺序执行，不能改配置或访问页面，也不会更新 `LAST USED`。
- `command.session({ name, summary, args, flags, run })` 将 `{ config, input, execution }` 交给 `run`。命令在会话内独占执行，零页时也可用。`config.current` 提供含默认值的已提交配置。返回 `config.change(saved => ({ options, data }))` 可提交新的配置和成功回执。
- `input` 由解析后的 `args` 与 `flags` 合并而成，字段名必须唯一。文件参数用 `callerPath()` 按调用 CLI 时的目录解析相对路径。文件列表用 `z.array(callerPath())`。
- 用 `execution.signal` 响应取消，通过 `execution.remainingMs()` 将剩余时间交给下游调用。直接返回业务数据，或用 `pluginResponse(data, attachments)` 提供附件。抛出 `CommandError(code, message, exitCode, attachments)` 提供结构化错误。 CLI 将返回值放在 `data` 中，顶层 `kind` 为 `result`。正常返回 `false` 或 `{ "ok": false }` 也算成功。抛错时请填写非空的错误码和消息。CLI 保留 1 到 255 的整数退出码，失败退出码无效时使用 1。

每次命令调用都会获得独立的原生 `AbortSignal`。宿主会捕获直接注册在 `execution.signal` 上的监听器抛出的异常和返回的 Promise 拒绝。插件和守护进程共用进程。插件应自行处理定时器、独立异步任务和自建信号监听器中的异常。插件里的同步死循环可能阻塞守护进程。

## 插件文案

在命令的 `run` 或校验回调内调用 `getLanguage()`，用返回的 `en`（默认）或 `zh-CN` 查询插件自带的词库。修改全局 `language` 后，下一条命令就能使用新语言。每个实例只执行一次 `create()`，请勿在其中缓存语言。命令名、错误码和 JSON 字段名保持不变。

命令帮助使用随包清单。要提供中文帮助，请将 `boathook.plugin.zh-CN.json` 放在插件入口文件旁。插件 ID、版本、API 版本和命令路径须与英文清单一致。缺少翻译的命令沿用英文帮助。

## 生命周期

- `prepareContext({ context, options, url, capabilities, onDispose })` 在 boathook 发起导航前收到 Playwright BrowserContext。可在此注册覆盖弹窗首请求的路由。支持网络规则时，`capabilities.networkRules` 提供按插件绑定的接口。
- `preparePage({ page, rawPage, onDispose })` 准备受管页。用 `rawPage` 建立观察，用稳定的 `page` 索引本页状态。通过 `onDispose` 登记清理。页面关闭或准备失败时释放页面资源，Chrome 关闭前释放上下文资源。
- `applyOptions({ previous, next, execution, onRollback })` 把已校验的配置应用到运行中资源，通过 `onRollback` 登记撤回。boathook 等待在途的页面准备，应用并保存配置。失败时倒序撤回。更新期间新开的页按最终配置准备。

## 打包

用声明插件 API 6 的 SDK 构建插件。npm 包需包含入口和 `boathook.plugin.json`。用 `@boathook/plugin-sdk/manifest` 的 `describePlugin(plugin)` 生成清单。用户可用 `boathook plugin install PACKAGE` 安装，用 `boathook --json help plugin ID` 查询命令参数和启动配置 schema。

## 许可证

[MIT](https://spdx.org/licenses/MIT.html)
