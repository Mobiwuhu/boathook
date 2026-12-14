# boathook

[English](README.md) · 简体中文

boathook 是面向开发者和 Agent 的 Chrome 自动化命令行工具。每个具名会话有独立的浏览器资料（profile），换个终端也能继续操作。页面命令、TypeScript 脚本和插件可以在同一个会话中使用。

## 安装并启动会话

在 Linux x86-64 或 Mac（Apple Silicon 和 Intel）上运行下面一条命令，安装最新稳定版。

```bash
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/Mobiwuhu/boathook/main/install.sh | bash -s -- --latest'
```

安装器把 `boathook` 放到 `~/.local/bin`，并下载发行版指定的 Chrome for Testing 和 FFmpeg。Bun 已内置于 boathook 可执行文件。重复运行会复用已经安装的同版本文件。如果已经下载发行包，解压后运行 `bash install.sh`。

从源码安装时，请使用 `.bun-version` 指定的 Bun 版本，然后在仓库中运行 `bash setup.sh`。如果想用已安装的 Chrome，在运行 `setup.sh` 前把 `BOATHOOK_CHROME_EXECUTABLE` 设为它的可执行文件路径。也可以用已安装的 Chrome 在仓库中编译并检查可执行文件。

```bash
bun install --frozen-lockfile
bun run build
./dist/boathook --json doctor
```

下面的命令假设 `boathook` 已在 PATH 中。启动会话后，可以用快照查看交互元素，再用快照中的元素引用点击或填表。

```bash
boathook start qa --url https://example.com
boathook --session qa snapshot -i
boathook --session qa screenshot
boathook stop qa
boathook start qa
```

会话名和模板名限 1 至 64 个 ASCII 字符。首位用英文字母或数字，后续还可以用点、短横线和下划线。

新会话默认空闲 24 小时后关闭。空闲关闭和 `stop` 都会保存浏览器资料和标签页地址，用同一个名字启动即可恢复。默认状态目录为 `~/.boathook`。可以设置 `BOATHOOK_STATE_DIR` 隔离运行数据，用 `BOATHOOK_CHROME_EXECUTABLE` 为新会话选定 Chrome。

用 `boathook session rename OLD NEW` 为已停止的会话改名，再用 `boathook start NEW` 恢复原有资料、配置和标签页。

`stop` 会通知正在执行的命令取消，给它们几秒钟收尾，并在确认 Chrome 释放浏览器资料后返回。JSON 回执的 `checkpoint` 为 `saved` 时，表示本次停止已保存标签页。为 `retained` 时，重开会恢复最后一次成功保存的标签页。用 `boathook start NAME` 重开会话，或用 `boathook restart NAME` 一次完成这两步。正常关停遇到标签页状态写入失败时，会话会保持运行，修复后可重试。

站点暂时无法打开时，下次启动还会尝试恢复保存的地址。

用 `boathook --help` 查看命令列表，用 `boathook help snapshot` 查看单个页面命令的参数。Agent 可以用 `boathook --json --llms-full` 获取命令目录。把 `--json` 放在命令前以获取结构化结果。

## 命名与选择标签页

同一会话的标签页共用 Chrome profile、登录态和插件配置。给标签页命名后，多个调用者可以各自指定目标页。

```bash
boathook --session qa tab new https://example.org/chat --name codem
boathook --session qa tab new https://example.org/plan --name wbs
boathook --session qa --tab codem snapshot -i
boathook --session qa --tab wbs tab switch
boathook --session qa --tab codem tab rename chat
boathook --json --session qa tab list
```

标签页名称可选，在会话内唯一，沿用会话名的字符规则并区分大小写。`t-` 前缀留给生成的 ID，纯数字用于选择标签页序号。`tab list` 显示从 1 起算的序号、ID、名称、网页标题、URL 和当前页标记。

用 `--tab NAME` 或 `--tab ID` 为本次命令选页。daemon 收到请求时把名称解析成稳定 ID。省略 `--tab` 时，命令可以执行后才读取当前页。`tab new` 和 `tab switch` 更新 CLI 当前页。改名保留 ID，固定的目标页关闭后，尚未执行的命令返回 `TAB_GONE`。

同页命令按顺序执行到清理结束，异页可以并行。脚本、Flow、标签页管理和共享配置变更在会话内独占执行。Flow 步骤可以只为本步选页，也可以用 `tab switch` 更新当前页。受管页打开的弹窗登记为会话中的未命名标签页。

用 `dialog status` 查看正在等待应答的原生对话框。页面操作等待应答时，在同一标签执行 `dialog accept` 或 `dialog dismiss`，原操作就能继续。执行超时时，boathook 关闭这次操作等待的对话框并等清理结束。页面命令会等已有对话框处理完毕，再发出浏览器操作。

`tab close` 默认关闭当前页，也可以用序号、ID 或全局 `--tab` 选页。关闭当前页后，按列表顺序切到下一页。当关闭的是末尾时，选中前一页。重开会话会恢复标签页 ID、名称、地址和当前选择。空会话重开后继续保持空白，直到新建标签页或在启动时明确传入 URL。

## 升级已安装的版本

```bash
boathook upgrade --check
boathook upgrade
```

在 Linux x86-64 上，`upgrade` 从发行包记录的 GitHub 仓库检查最新稳定版。在 macOS 上，下载安装脚本后，在终端运行 `bash install.sh --latest`。

安装器校验发行包、Chrome、已保存的标签页文件和各会话当前使用的插件入口。在询问是否停止会话前，安装器列出与目标版本不兼容的会话。也可以在解压发行包后，用 `bash install.sh --dry-run` 检查选定状态目录的兼容性。

确认后，安装器用旧版 CLI 停止这些会话，在会话保存并退出后切换入口。兼容性检查或会话关停失败时，入口保留旧版。用 `boathook start NAME` 重开已停止的会话，继续使用原浏览器资料和标签页地址。

无人值守时，给 `boathook upgrade` 或安装脚本传入 `--yes`，明确授权停止会话。

用 `boathook upgrade --repo OWNER/REPO` 指定发行仓库，或者用 `boathook upgrade --archive ./boathook-linux-x64-0.2.0.tar.gz` 从本地发行包升级。用 `boathook --json upgrade --check` 查询已安装版本和可用版本。

## 登录模板与脚本

按模板名打开登录草稿，确认账号后保存。新会话就能复用这次登录。

```bash
boathook template login work --url https://staging.example.com/
boathook --template work snapshot -i
# 完成登录并核对账号后保存
boathook template save work
```

以后要补登其他站点，运行 `boathook template login work --url https://support.example.com/`，登录后再保存。中途离开时，用 `boathook template login work` 就能继续上次的草稿。模板默认入口仍是首次指定的网址。

每次保存成功后都会替换上一份模板快照。已经从模板派生的会话保留各自的浏览器资料。

用 `boathook template rename OLD NEW` 为已保存的登录模板改名。

```bash
boathook start regression --template work
boathook --json --session regression run ./check.ts --input-json '{"case":"smoke"}'
```

脚本默认导出一个函数，参数为 `{ page, context, input, args, signal }`。函数可以调用 Playwright API 并导入项目依赖。把 `signal` 交给支持取消的操作。用 `boathook status qa` 可以查看当前命令和已运行的毫秒数。

## 运行 Flow

把可复跑的步骤保存在项目的 `flows/check.json` 中。命令名和参数沿用 CLI 写法。

```json
{
  "variables": ["url", "expected"],
  "steps": [
    { "cmd": "goto", "args": ["{{url}}"] },
    { "cmd": "assert", "args": ["text-contains", "{{expected}}"] }
  ]
}
```

```bash
boathook --session qa flow check \
  --var url=https://example.com/ --var 'expected=Example Domain'
```

用 `flow ./check.json` 可以直接运行文件。会话启用了 `headers` 插件时，可以在流程中加入 `{ "cmd": "plugin", "args": ["headers", "list"] }`。

用 `flow init smoke` 创建流程文件，用 `flow list` 查看已保存的流程。CI 可以把 `--reporter junit` 的输出重定向到 XML 文件。步骤失败时仍会生成报告，并返回非零退出码。完整选项见 `boathook help flow`。

用 `--json` 查看命令回执里的 `attachments`。截图、trace 和插件证据均包含 `name`、`path` 和 `contentType`。命令失败时，已生成的附件也随回执返回。Flow JSON 按步骤记录附件，JUnit 在每个步骤的 `<system-out>` 中记录文件引用。

## Chrome 启动参数

首次安装时，发行包安装器和 `setup.sh` 会自动创建 `~/.boathook/config.json`。指定状态目录时使用 `$BOATHOOK_STATE_DIR/config.json`。已有文件原样保留，重装和升级也会保留用户设置。

```json
{"browser":{"chrome":{"args":["--disable-features=LocalNetworkAccessChecks"]}}}
```

这会关闭新会话中所有站点的 Chrome 本地网络访问检查。访问不可信站点时，把文件中的 `browser.chrome.args` 设为 `[]`，或按下方 `plain` 示例仅对单个会话取消该设置。

```bash
boathook config validate --config-json '{}'
boathook start custom --config-json '{"browser":{"chrome":{"args":["--lang=en-US"]}}}'
boathook start plain --config-json '{"browser":{"chrome":{"args":[]}}}'
```

会话传入的数组会整体替换本机数组。省略该字段时沿用本机默认值，传 `[]` 可取消继承。主浏览器和临时角色浏览器共用保存的设置。重开会话沿用已保存的配置。要重新读取本机默认值，用 `boathook restart NAME --config-json ...` 提交包含插件在内的完整会话 JSON，并省略 `browser.chrome.args`。

每项只传一个可信的 `--flag` 或 `--flag=value`。boathook 按顺序交给 Patchright，由 Chrome 处理同名开关。`--disable-features` 等开关可能覆盖上游默认值。进程参数和会话文件里会出现参数值，请勿传入凭据。浏览器资料、调试连接、实例标识、无头模式、用户代理和代理服务器由 boathook 管理。

## 会话配置与插件

用 `boathook plugin install SPEC` 安装可选插件，再用 `--plugin ID` 或启动 JSON 为会话选择插件。运行 `--session NAME plugin enable` 或 `plugin disable` 可以切换该会话加载的插件。插件配置命令会应用并保存运行中会话的选项。[插件示例](examples/plugin-example.ts)

下面的示例使用 `headers` 插件，通过 `--with-plugins` 构建的发行包包含这个插件。

~~~bash
boathook start qa-headers --plugin headers
boathook --session qa-headers plugin headers set x-debug-mode preview
boathook --json --session qa-headers config inspect
~~~

## 验证源码构建

```bash
bun run check
bun test
bun run build
bun run test:integration
bun run test:network
```

最后两条命令使用编译版 CLI、Chrome、独立 profile 和本地测试服务。网络测试还需要 OpenSSL。仓库的复用型 GitHub Action 位于 `.github/actions/boathook`，接收 JSON 数组形式的命令参数。

安装 Java 和 TLC 后，可以复跑选页、命令顺序和浏览器清理的有界模型检查。`parallel` 输出两张 Tab 的浏览器调用同时在途的一条轨迹。 [TLC 发行包](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4) · [会话模型](test/model/SessionControl.tla)

~~~sh
BOATHOOK_TLC_JAR=/absolute/path/to/tla2tools.jar sh test/model/check.sh
BOATHOOK_TLC_JAR=/absolute/path/to/tla2tools.jar sh test/model/check.sh parallel
~~~

## 架构

软件地图展示进程与持久化、命令如何获得 Tab 或 Session 执行权，以及页面和插件如何准备与释放资源。新增页面命令沿用运行时的选页、截止时间和清理机制。会话命令可提交共享配置。Flow 复用同一套命令入口，持有会话执行权直到最后一步完成收尾。 [模型](docs/model.c4) · [视图](docs/views.c4)

调整组件边界、状态归属或依赖关系时，先修改模型并预览，再实现代码。评审时一并检查模型与实现是否一致。

```bash
bun x --bun likec4@1.61.1 validate --max-warnings 0 .
bun x --bun likec4@1.61.1 start .
```

## 自动发版

合入 `main` 的提交使用 Conventional Commits。

- `fix(scope): description` 升 patch，`feat(scope): description` 升 minor。
- 冒号前的 `!` 或 `BREAKING CHANGE:` 尾注升 major。`0.x` 遇到破坏性变更升至 `1.0.0`。
- `chore`、`docs`、`test`、`ci`、`refactor` 等维护提交只有标记为破坏性变更时才触发发版。

`main` 通过 CI 后，流水线按上次发布以来的最高级别统一升级 CLI 和两个 npm 包。没有需要升版的提交时跳过发布。Squash 合并时，在合并后的提交中保留类型和破坏性标记或尾注。 [发版流程](.github/workflows/release.yml)

## 许可证

boathook 按 MIT 许可证发行。[MIT 许可证](LICENSE)
