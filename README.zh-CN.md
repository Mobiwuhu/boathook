<h1 align="center">
  <img src="assets/readme/boathook.svg" width="100%" alt="boathook 在同一个 Chrome 会话 qa 中按名称操作 home 和 docs 两个标签页">
</h1>

<div align="center">

[English](README.md) · [安装](#快速上手) · [标签页](#命名与选择标签页) · [页面检查](#组合页面检查) · [插件](#会话配置与插件)

</div>

**boathook** 是面向开发者和 AI Agent 的 Chrome 自动化命令行工具。在一个终端启动会话，换个终端就能按名称操作其中的标签页。命令行和 Playwright 脚本共用同一个浏览器，每个会话都有独立的用户资料。

## 快速上手

在 Linux x86-64 或 macOS（Apple Silicon 或 Intel）上安装[最新稳定版](https://github.com/Mobiwuhu/boathook/releases/latest)。安装器会下载 Chrome for Testing，发行包自带 FFmpeg。CLI 内置插件包管理器。

```bash
bash -o pipefail -c '
  curl -fsSL https://raw.githubusercontent.com/Mobiwuhu/boathook/main/install.sh |
    bash -s -- --latest
'
```

> **会话保留期限** · 全新安装后，普通会话默认闲置 1 天停机，闲置满 7 天自动删除会话资料。[调整或关闭自动清理](#自动停机和删除)。
>
> **本地网络访问** · 首次安装后，新会话默认对所有站点关闭本地网络访问检查。访问不可信站点前，请先[恢复检查](#chrome-启动参数)。

默认安装目录是 `~/.local/bin`。确保它在 `PATH` 中，然后打开网页，查看无障碍树。

```bash
boathook session start qa \
  --url https://example.com
boathook --session qa snapshot --selector a
```

```text
[page] "Example Domain"

@e1 [link] "Learn more"
```

请使用实际快照返回的引用。以上面的结果为例，运行 `boathook --session qa assert visible @e1` 可以检查链接是否可见。元素换序或仅改变网址锚点后，引用仍指向原节点。刷新、节点被替换或切帧后，需要重新获取快照。只有最新视图中的引用可用。同一节点的角色和名称不变时可以沿用引用。虚拟列表可能复用节点，写入前请核对行的业务标识。

默认显示无障碍树。`-i` 或 `--interactive` 保留控件、标题、状态和对话框。`--selector CSS` 将范围限定为当前帧内唯一匹配的元素。`--depth N` 限制显示深度，根节点从 0 算起。`--compact` 隐去无名分组并保留其中的内容。`--urls` 显示解析后的 HTTP(S) 链接目标，省去凭据、查询参数和锚点。可见模态框打开时，默认范围跟随模态框。显式选择背景范围时，只能查看内容，结果不含引用。

运行 `boathook --json --session qa snapshot --regex '^Save' --max-results 2`，在当前视图中只读搜索，显示前两处命中及其祖先与相邻节点。`--text save` 按字面查找子串，忽略大小写。`--regex` 区分大小写。两者都检索名称、提示与 `--urls` 显示的链接网址，排除表单值。

`data.search` 返回命中总数 `total`、显示数 `shown` 和截断标记 `truncated`。命中项的 `matchPath` 是筛选前视图中从 0 开始的索引路径。只有命中项可能带引用。即使只显示一条，也要查看总数再选择操作目标。搜索成功后，旧引用失效，即使没有匹配项。

只读轮询时，在相同的 `--json` 快照命令后加 `--since SNAPSHOT_ID`，传入此标签页上一份结果的 `data.snapshotId`。文档、视图与驱动节点均未变时，`kind: "unchanged"` 省略 `nodes`，返回 `baseSnapshotId`、`baseRevision`、新 ID 和修订号，以及 `refsInvalidated: true`。保留原内容，丢弃全部旧引用，下一次轮询使用新 ID。基线不符或过期时返回完整结果。需要操作元素时去掉 `--since` 重新获取引用。

要继续使用引用，可用 `snapshot --delta`。它与 `--observe` 共用该标签页最近一份视图。两者都省略表单值预览，只改输入框内容时可能仍显示未变化。核对字段请用 `get value`。`--delta` 不能与搜索或 `--since` 同用。

### 比较两个网址

```bash
boathook --session qa diff url https://baseline.example.com/page https://current.example.com/page --screenshot
```

`diff url` 在临时标签页比较文档结构，保留当前标签页和引用。加 `--screenshot` 可同时比较截图，加 `--full` 可截取整页。`--threshold` 指定单个颜色通道的容差，取值 0 到 1，默认 0.1。结构变化独立报告。

## 命名与选择标签页

在 `example.com` 页面上，把当前标签页命名为 `home`。再打开 `docs`，它就成了当前页。

```bash
boathook --session qa tab rename home
boathook --session qa tab new \
  https://docs.github.com --name docs

boathook --session qa --tab home title
# Example Domain

boathook --session qa title
# GitHub Docs
```

**`--tab` 只为这条命令选页。** 读完 `home` 的标题后，当前页仍是 `docs`。省略 `--tab` 就会读到它的标题。运行 `boathook --session qa --tab home tab switch` 会把 `home` 切到 Chrome 前台，并设为后续命令的默认页。

脚本需要在多次调用中固定同一页时，只读取一次标签页 ID。改名保留该 ID。原页关闭后，即使有新页沿用旧名，使用原 ID 也会返回 `TAB_GONE`。省略 `--tab` 就恢复使用当前页。`tab switch` 的 JSON 回执包含 `tabId`、`name` 和 `activeTabId`。`--tab home click #save` 这样的定向操作保留 CLI 当前页和 Chrome 前台。在 Chrome 中手动切页时，CLI 默认页保持不变。

```bash
TAB_ID=$(boathook --json --session qa tab list | bun -e 'const { data } = await Bun.stdin.json(); const tab = data?.find(({ name }) => name === "docs"); if (!tab) process.exit(1); console.log(tab.tabId)')
boathook --session qa --tab "$TAB_ID" title
boathook --session qa --tab "$TAB_ID" snapshot
boathook --session qa title
```

同一会话中的标签页共用登录态和插件。不同标签页上的命令可以并行，同页的下一条命令会等上一条收尾。脚本、标签页增删或切换、共享配置变更会独占会话。

`a11y audit` 和不带 URL 的 `seo` 只占用目标标签页。`seo URL` 独占会话。`video status` 读取最近确认的录制状态。截图、跟踪、视频和 VRT 清单读取查询时可见的文件。这些状态和清单查询无需进入浏览器队列。

### 控制后台标签页

默认每个标签页都模拟焦点和可见状态，`run-code` 脚本同样生效，Chrome 当前前台标签不会因此切换。这可能增加 CPU 开销，也可能改变网站对焦点和可见性的处理。使用 `tab keep throttled` 可让该标签恢复 Chrome 原生后台调度；此模式下内置输入会临时模拟焦点，`run-code` 中的操作则受原生调度影响。冻结页可用 `tab switch` 切到前台继续输入，也可用 `tab keep throttled` 在后台恢复。

使用 `tab keep live` 可恢复默认的焦点模拟。用 `tab keep frozen` 暂停隐藏的标签页，用 `tab keep throttled` 恢复 Chrome 原生后台调度。`tab switch` 会让冻结页恢复原生调度，`live` 页面会保留该策略。关页或重启会话后，后台策略失效；新建标签页默认使用 `live`。

boathook 在登记页面时启用焦点模拟。`tab new` 在导航前等待登记完成；网站自行打开的弹窗可能在登记前运行首段脚本，因此首次读取的焦点和可见状态不保证已经模拟。

```bash
boathook --session qa --tab home tab keep live
boathook --session qa --tab home tab keep frozen
boathook --session qa --tab home tab keep throttled
```

模拟焦点时，Chrome 仍可能降低后台页的渲染速度和指针事件频率。

### 超时后如何恢复

排队和执行分别计时。`commands.timeout` 决定排队时限，也决定普通命令和插件命令的默认执行时限。新会话默认使用 25 秒。重新打开已有会话时，若未传入新配置，会沿用该会话保存的时限。

以下动作各自声明了执行时限。对这些动作，`commands.timeout` 只影响排队时限。

| 动作 | 默认执行时限 |
| --- | --- |
| `back`、`forward`、`reload` | 10 秒 |
| `trace stop` | 30 秒 |
| `benchmark`、`video stop` | 60 秒 |
| `goto` | 最多等 60 秒到 `DOMContentLoaded`，随后最多再等 5 秒到 `load` |

命令内的每一步都使用剩余时间。例如，`login` 最多用 5 秒查找首选输入框或按钮，找不到时再尝试其他名称。填写或点击一旦开始，超时后就会停止尝试。请先检查页面，再决定是否重试。

导航超时后，Chrome 仍可能完成原请求。立即再次刷新可能中断尚未结束的导航。先用 `url` 和 `snapshot` 检查当前页面。

要临时调整排队和执行时限，可在命令前加 `--timeout`，单位为毫秒。例如，执行 `boathook --session qa --timeout 90000 goto https://example.com` 时，即使排队等了 20 秒，导航仍有 90 秒的执行时间。CLI 等待回执的时间为排队时限与执行时限之和再加 1 秒，最高不超过计时器上限。

用 `boathook --json session status qa` 查看 `activeCommand.phase`。执行中为 `running`，超时后仍在收尾时为 `draining`。排队超时的命令没有执行。执行超时通常返回 `COMMAND_OUTCOME_UNKNOWN`。重试写操作前先核对结果。boathook 不会自动重放命令。执行 `click` 或 `dblclick` 时，如果 CLI 断开，驱动会取消对元素可操作状态的等待。已经发给 Chrome 的输入仍可能生效。

命令超时或 CLI 意外断开时，boathook 会终止 `run-code` 的脚本 Worker。每次脚本结束时，boathook 都会取消该脚本在驱动中尚未完成的操作，包括还在等待匹配元素的点击和填表。请在脚本返回前用 `await` 等待需要完成的操作。

对于普通浏览器调用和插件命令，boathook 会停止等待，撤销旧命令发起新浏览器操作的权限，保留标签页和会话。同一页的下一条命令可以在旧调用返回前开始。已经交给 Chrome 的点击、导航、网页脚本和网络请求仍可能生效。网页内部的同步死循环仍可能让该页失去响应。

排队中的会话命令可能让所有标签页的后续命令等待。运行 `boathook --json session status qa`，在 `data.running` 中查找 `data.queued.barrier.waitingFor` 列出的标签页 ID，就能定位队列中第一条独占命令在等待哪些操作。`data.queued.count` 是当前排队的命令总数。

取消后，boathook 停止等待下载回执、爬取间隔和事件订阅。每次浏览器操作的弹窗回复、驱动清理和临时页关闭共用一秒收尾时间。按压输入有单独的恢复规则。更新插件配置时，等待页面准备的阶段可以取消。一旦开始应用变更，会话会保留执行权直到提交或回滚结束。

更新期间调用方超时或断连时，已排队和新到的浏览器命令都会返回 `CONFIG_UPDATE_PENDING`，且不会执行。`data.configurationUpdate` 会列出插件名、当前阶段（`apply` 应用、`persist` 保存或 `rollback` 回滚）、已用时间和 `stalled` 标记。确认提交或成功回滚后，可以重新发起命令。若更新始终没有返回或回滚失败，用 `boathook session restart qa` 重启会话。重启可能丢失未保存的页面内容。

插件运行在守护进程内，取消后仍可能继续自己的异步工作。如果守护进程的事件循环在命令到期 10 秒后仍无法处理超时，看门狗可以终止该会话。命令本身的超时时间不变，主动停机仍最多等待在途命令收尾 5 秒。CLI 可能收到 `SESSION_DISCONNECTED`。用 `boathook session start qa` 重新打开最近保存的标签页，未保存的页面内容可能丢失。

### 验证网络与布局

`offline on` 让受管页面及后续新标签页断网。浏览器仍可能命中缓存。`throttle` 只对指定标签页限速。恢复联网后，该页仍然限速，直到关闭限速或关页。重启会话会清除这两项设置。

```bash
boathook --session qa throttle --latency 800
boathook --session qa offline on
boathook --session qa offline off
boathook --json --session qa throttle status
boathook --session qa throttle off
```

`responsive` 在临时页加载当前网址或 `--url` 指定的网址。`vrt baseline` 和 `vrt check` 同样使用临时页，保留原页的文档和视口。用 `--url` 临时指定基线网址时，检查时也要传入相同的网址。

`diff url`、`responsive` 和 VRT 遇到 HTTP 错误会失败。VRT 先校验配置，整组截图成功后才替换基线图片。`vrt update` 使用 `vrt list` 列出的完整基线名称。

### 跨命令按住键盘键或鼠标键

```bash
boathook --json --session qa --tab shop keydown Shift
boathook --session qa --tab shop --input-hold ID press ArrowDown
boathook --session qa --tab shop --input-hold ID keyup Shift

boathook --session qa --tab shop mouse move 50 100
boathook --json --session qa --tab shop mouse down left
boathook --session qa --tab shop --input-hold ID mouse move 350 250 --steps 12
boathook --session qa --tab shop --input-hold ID mouse up left
```

把 `ID` 换成按下回执中的 `data.inputHold`，用同一标签页的名称或回执中的 `tabId` 选页。一次持有可包含一个键盘键和一个鼠标键，补按另一类时复用原 ID 与截止时间。错误或重复释放会返回错误，且不会发送输入。其他调用者仍可操作其他标签页。可能间接松开按键的操作要求先显式释放。

按压默认在 10 秒后到期。首次按下时可用 `--hold-for MS` 指定时长，最长 30 秒。用 `--input-hold ID input cancel` 释放两类按键。导航、关页、停止会话和命令超时同样会清理按压。输入动作执行失败时也会回收按压。松错键会在派发前被拒绝，原按压保留。按压到期或命令超时后，boathook 阻止新输入，最多再等 1.5 秒确认在途的按压或移动。无法确认时保留输入限制，不盲目松开鼠标。其他标签页仍可执行页面命令。Chrome 可能逐步限制后台页的移动频率。只关心落点时，可减少按住鼠标移动的 `--steps`。如果按键或鼠标按压无法释放，boathook 会保留该页并阻止复用这次按压。请用 `tab close` 关闭受影响的标签页后再继续。

遇到 `INPUT_HELD` 时，继续操作请使用本次按压返回的 ID，或等待自动释放。重试前先检查页面结果。`--json` 回执的 `error.details` 包含 `tabId`、`kind`（`mouse`、`keyboard` 或 `both`）、鼠标按键 `button`（如有）、到期时间 `expiresAt`（Unix 毫秒时间戳）和距到期的估计时间 `remainingMs`。会话级命令在 `error.details.holds` 中逐页列出占用信息。到期后仍需确认释放，清理期间或释放失败时 `remainingMs` 为 `null`。错误回执不会暴露按压 ID 和键盘按键值。

### 导航、读正文和执行表达式

启动具名会话用 `session start NAME --url URL`，已有标签页内用 `goto URL`。`goto` 返回最终地址、标题、实际 HTTP 状态和重定向链。HTTP 错误页加载成功时会返回状态和页面结果。请求失败时会返回导航错误。同文档导航等没有 HTTP 响应的情况在 JSON 中用空状态值表示。

`goto` 默认最多等 60 秒到 `DOMContentLoaded`，随后再等最多 5 秒到 `load`。仅第二段等待超时时，导航仍然成功。设置 `--timeout` 后，第一段可用完整的执行时限，第二段在剩余时间内最多再等 5 秒。页面异步渲染时，可用 `wait` 等待目标元素出现。

为避免历史导航后出现失效的 iframe 引用，boathook 会关闭 Chrome 的前进后退缓存。跨文档前进或后退时，页面可能重新加载，保存在内存里的状态也可能重置。

`text` 读取所选文档的可见正文，最多 50,000 个 UTF-16 码元。传入选择器或快照引用可读取单个元素的文字。

`eval` 接受 JavaScript 表达式，也可用 `--stdin` 读取多行 UTF-8 文本。源码上限为 128 KiB。

```bash
boathook --json --session qa goto https://example.com/guide
boathook --session qa text
boathook --session qa eval --stdin <<'JS'
const headings = [...document.querySelectorAll('h1, h2')];
headings.map(heading => heading.textContent);
JS
```

### 查看请求和页面异常

`network requests` 显示所选标签页最近 500 条请求和连接，包括进行中和失败的请求。`--filter` 按正则匹配列表里展示的 URL，查询参数值会被隐藏。它可与资源类型、HTTP 方法和状态过滤组合，状态支持单个状态码、区间或类别。按字面匹配正则特殊字符时需要转义，例如 `--filter 'api\.example\.com'`。

用列表返回的 ID 执行 `network request` 查看详情，包括浏览器提供的请求头和响应头的原值。默认 `--content none` 不读正文，`text` 预览文本，`all` 还包含二进制的 Base64。仅预览 Chrome 仍保留、长度已知且不超过 64 KiB 的未压缩响应。超限时 `responseBody` 为 `null`，`responseBodyHint` 提示用 `network response-body ID` 读取完整正文。

通过同一个 ID 可以单独读取一项，命令分别是 `network request-headers`、`network response-headers`、`network request-body` 和 `network response-body`。独立正文命令读取 Chrome 能返回的内容，文本直接输出，二进制响应保存为文件。用 `--filename` 指定保存路径。使用 `--json` 时，保存成功返回路径，正文不可读取时返回 `null`。事件流关闭后才能读取它的响应正文。

`console --level error` 筛选控制台错误日志，`console --exceptions` 查看当前标签页未捕获的 JavaScript 异常。两者都可重复读取。`console --clear` 返回并清空普通日志，`console --exceptions --clear` 返回并清空异常。两份历史与 `--observe` 相互独立。

```bash
boathook --json --session qa network requests --filter '/api/(users|projects)' --type xhr,fetch --method GET --status 4xx
boathook --session qa network request REQUEST_ID
boathook --session qa network request-headers REQUEST_ID
boathook --session qa network response-headers REQUEST_ID
boathook --session qa network request-body REQUEST_ID
boathook --session qa network response-body REQUEST_ID
boathook --session qa network response-body REQUEST_ID --filename response.bin
boathook --session qa intercept add '**/analytics/**' --abort --type fetch
boathook --session qa intercept add '**/api/demo' --body '{}' --allow-origin https://app.example.com
boathook --session qa console --level error
boathook --session qa console --exceptions --clear
```

查询历史时用正则 `network requests --filter '/api/save$'`。改变后续请求时用 Playwright 通配模式，例如 `intercept add '**/api/save' --method POST --status 503`。固定响应至少指定 `--status` 或 `--body`，只传正文时状态码为 200，只传状态码时正文为空。`--content-type` 指定响应的 MIME 类型，默认 `application/json`。用 `--allow-origin` 允许一个精确的 HTTP(S) 来源读取模拟响应。

**从 9.5.0 升级**时，将 `intercept add` 的 `--resource-type` 改为 `--type`。依赖默认空响应的脚本须加 `--status 200`。同一通配模式下，改变方法或资源类型会返回 `INTERCEPT_CONFLICT` 并保留原规则。需要同时拦截两种类型时，一次指定 `--type fetch,xhr`。

### 查看 WebSocket 消息

```bash
boathook --json --session qa --tab edit network requests --type websocket
boathook --json --session qa --tab edit network request CONNECTION_ID
boathook --json --session qa --tab edit network frames CONNECTION_ID --direction received --content all
```

查看已有连接无需登记规则。每次重连都会得到新的 ID。通过请求详情查看握手和 `socket.state`。方向以页面为准，省略 `--direction` 可查看双向消息。默认 `--content text` 返回文本和二进制摘要，`none` 仅返回元数据，`all` 还返回已保留二进制的 Base64。每页最多保留 1,000 条消息、正文合计最多 4 MiB。单条超过 1 MiB 时仅记录元数据。解码前检查 `evicted`、`truncated` 和 `unavailable`。消息和请求头可能包含敏感信息。

直连时 Chrome 可能省略页面发送的 Blob 正文。无法判断长度时会标记 `unavailable: true` 和 `bytes: null`。若需采集后续发送的 Blob，在建连前运行以下命令，再让页面重新连接。`--passthrough` 将匹配的新连接与**真实服务**双向原样转发并按上述限额记录消息，无需脚本。它无法补录旧消息。替换或撤销规则会关闭接管的连接。

```bash
boathook --session qa --tab edit intercept add '**/ws' --type websocket --passthrough
# 页面重连并发送消息后，用新连接的 ID 读取正文
boathook --json --session qa --tab edit network requests --type websocket
boathook --json --session qa --tab edit network frames CONNECTION_ID --direction sent --content all
boathook --session qa --tab edit intercept remove '**/ws'
```

单独执行 `network requests --clear` 会清除 HTTP 记录、已结束的连接、旧消息和握手头，并重置消息计数。活跃和建连中的连接沿用原 ID 记录新消息。拦截规则及其累计计数保留。

### 在同一页跨命令模拟请求

请在专用测试页加载可信的本地 JS 或 TS 文件。脚本拥有当前用户的系统权限，路径按调用目录解析。以下示例假设 edit 页会提交计划 42 的新标题、读取详情或连接 `/ws`。在登记对应规则后和移除前操作页面，再根据回执核对结果。

```bash
pattern='**/api/plan/{save,detail}{,?*}'
boathook --json --session qa --tab edit intercept add "$pattern" --handler ./examples/plan.js
boathook --json --session qa --tab edit intercept list
boathook --json --session qa --tab edit network requests --method POST
boathook --json --session qa --tab edit network request REQUEST_ID
boathook --session qa --tab edit intercept remove "$pattern"

boathook --session qa --tab edit intercept add '**/ws' --type websocket --handler ./examples/events.ts
boathook --session qa --tab edit intercept remove '**/ws'
```

[plan.js](examples/plan.js) 默认导出 `(route, request)`。第一次保存返回 503，第二次返回 200，随后查询详情时只改写标题。先确认页面显示本次错误，再重试。将请求详情里 `interceptions` 的规则 ID 与登记回执对照。`mocked` 且 `upstream: not_sent` 表示该规则在本地应答，不能据此确认后端已保存。Service Worker 接管的请求和弹窗首个请求可能绕过页面路由。

- HTTP 规则按 Playwright URL glob 匹配，可叠加 `--method POST` 和 `--type xhr,fetch`。固定应答、`--abort`、`--handler FILE` 三选一。后登记的规则优先，脚本用 `route.fulfill()` 本地应答或 `route.abort()` 中止请求。跨域读取模拟响应需要显式指定 `--allow-origin`。
- 加工上游响应时只能调用一次 `route.fetch({ maxRedirects: 0 })`，之后只能应答或中止。API 客户端会绕过浏览器插件规则，因此首版只允许无插件会话中的同源 GET，排除导航和事件流。动态正文解码后上限为 4 MiB。禁止加工后再次放行原请求。
- WebSocket 必须用 `--type websocket` 搭配 `--abort`、`--passthrough` 或 `--handler FILE` 三者之一，只影响后续新连接。纯本地回显可写 `export default ws => ws.onMessage(m => ws.send(m))`。[events.ts](examples/events.ts) 用 `ws.connectToServer()` 连接真实服务，丢弃第一次匹配的推送。在某一方向注册监听后，脚本负责该方向的转发。丢弃的推送标为 `action: dropped`，不计入页面已接收数。
- `intercept list` 在代理建连期间显示 `pending`。浏览器确认上游连接打开后计入 `fetched`，握手失败计入 `failed` 并在 `lastError` 记录连接 ID。每条连接按调用顺序发送 Blob、文本和缓冲区。正常关闭时等待已接收的消息处理完成，等待上限为会话命令时限。显式移除规则会取消未完成的处理。
- 刷新保留每条规则独立的模块状态。同一模式重新登记时加载成功后才替换。改变方法或资源范围前先移除旧规则。移除、替换和 `intercept clear` 会关闭对应规则接管的连接，关页时释放规则。每次请求或消息处理沿用会话的 `commands.timeout`。抛错或 HTTP 漏答时中止本次操作。超时或 Worker 退出后规则标为 `faulted`，继续阻止匹配流量，直到替换或移除。

### 改写发给后端的 HTTP 请求

**这会真实发送请求。** [rewrite.js](examples/rewrite.js) 把计划 42 的优先级改成 `P0` 再提交 POST。示例使用本地测试服务。先注册规则，再在同一页提交表单。

```bash
boathook --session qa --tab edit intercept add 'http://127.0.0.1:3000/api/plan/save' --method POST --handler ./examples/rewrite.js
```

- `route.continue(options)` 直接交给浏览器发送，跳过后续规则。`route.fallback(options)` 把改动传给后续规则，若无人处理，最终也会发给后端。与 Playwright 1.66 实测一致，后续规则按改过的 URL 和方法匹配。请求处理期间若遇到已被替换或移除的匹配规则，本次请求以 `REMOVED` 中止。
- 两者都支持 `url`（协议不变的 HTTP 或 HTTPS 绝对地址）、`method`、`headers` 和 `postData`（字符串、Buffer 或 JSON 值）。请求头传完整集合，例如 `{ ...request.headers(), 'x-test': '1', 'x-old': undefined }`。`Cookie`、`Host` 等受限头由浏览器控制。发送 JSON 时显式设置内容类型。调用 `route.fetch()` 后只允许应答或中止。
- `network request ID` 保留页面原始请求，逐条显示 `overrides` 改写字段名。`continued` 表示已交给浏览器发送。确认写入成功仍需核对响应和实际回读结果。

### 查看和重置浏览器状态

```bash
boathook --session qa --tab checkout console --level warning
boathook --session qa --tab checkout console --clear
boathook --json --session qa cookies get --domain 127.0.0.1
boathook --session qa --tab checkout cookies set fixture ready --url http://127.0.0.1:8080 --path /checkout --http-only
boathook --session qa --tab checkout cookies clear --url http://127.0.0.1:8080 --path /checkout --name fixture
boathook --session qa --tab checkout storage local set ready yes --origin http://127.0.0.1:8080
boathook --json --session qa --tab checkout storage local get ready
boathook --session qa --tab checkout storage session clear --origin http://127.0.0.1:8080 --dry-run
```

读取控制台会保留所选标签的日志。`console --clear` 返回并清空该标签的控制台日志，`--level` 单独使用。

`cookies get` 列出会话的 Cookie 元数据，省略 Cookie 值。设置或清理时，`--url` 必须与所选标签的顶层 HTTP(S) 来源一致。设置仅绑定精确主机的 Cookie，`--path` 默认是 `/`，可通过 `--expires` 指定 Unix 秒时间戳，也可设 `--secure`、`--http-only` 和 `--same-site Strict|Lax|None`。清理只匹配该主机的非分区、主机专属 Cookie，可通过 `--path` 和 `--name` 缩小范围。Cookie 在同一主机的不同端口间共享。

`storage local` 和 `storage session` 均支持 `get [KEY]`、`set KEY VALUE` 和 `clear [KEY]`。按键读取时，JSON 用 `""` 表示空字符串，`null` 表示键不存在。批量读取默认列出键，使用 `--values` 查看值。写入和清理时，`--origin` 必须与所选标签的顶层文档来源一致。同源标签共享 localStorage，sessionStorage 按标签和来源隔离。`--dry-run` 可预览会清除多少条记录。键或值以连字符开头时，在选项后加 `--`。

`auth-state save FILE` 将 Cookie 和本地存储保存到私有文件。`auth-state load FILE` 用临时文档合并存储项，保留无关的键，随后在原网址刷新当前页。请勿将状态文件提交到版本库。

### 设置视口或设备

`viewport set` 同时更改当前标签页和后续新标签页的默认设置。该命令和带显示选项的 `goto` 只占用目标标签页，其他已打开的标签页可以继续执行命令。视口修改与新页初始化按顺序执行。变更失败或取消时保留原默认值，回滚最多等待 1 秒。已发送给 Chrome 的设置仍可能生效，重试前请用 `viewport get` 核对。`tab new` 在导航前应用默认设置。网页自行打开的弹窗可能先发出请求、运行脚本，随后才登记到会话。需要验证首屏行为时请用 `tab new`。重启会话会恢复启动时的默认设置。

```bash
boathook devices search 'iPhone 14'
boathook devices info 'iPhone 14'
boathook --session qa viewport set 1920x1080
boathook --session qa tab new https://example.com --name shop
boathook --session qa goto https://example.com --device 'iPhone 14'
boathook --json --session qa viewport get
boathook --json --session qa screenshot take --out phone.png
boathook --session qa viewport set 640 480 2
```

用 `devices list` 查看设备目录。Chromium 模拟屏幕尺寸、移动布局、触摸、像素比和用户代理。网页使用设备宽度、初始缩放为 1 时，iPhone 14 的视口为 390×844 CSS 像素，截图为 1170×2532 像素。普通尺寸和 `--preset mobile` 等尺寸预设都会清除设备模拟。`goto` 可以选用 `--viewport WxH`、`--preset` 或 `--device` 之一。设置生效后即使导航失败，也会保留设置。

`viewport get` 显示实测尺寸、该页设置和新页默认值。JSON 还提供驱动记录 `driver` 和差异 `differences`。脚本、插件或外部 CDP 客户端改动页面后，驱动记录可能过时，请查看 `actual`。这些改动不会传播到新标签页。

`screenshot take` 默认截取视口。用 `--full` 截取整页。超高页面降级为视口截图，回执标记 `truncated: true`。`--selector CSS_OR_REF` 在选中帧内定位唯一元素，裁剪范围使用主页面的 CSS 坐标。原节点被替换后，即使位置和大小相同，旧图也会失效。JSON 提供 CSS 截图范围、实际像素尺寸、滚动位置、视觉视口和每页独立的 `screenshotId`。只有该页最新的稳定截图可用于坐标换算。导航、滚动、调整尺寸后，或 `usable` 为 false 时请重新截图。DOM 引用使用独立的 `snapshotId`。页面可能在点击时变化，优先用元素引用。

`boathook --session qa video start` 录制开录时的 CLI 当前页。手动点击 Chrome 标签不会改变 CLI 当前页。用 `boathook --session qa --tab red video start` 可直接录制名为 `red` 的标签页。开录后切页不影响录像。每个会话同时只能录一页，用 `boathook --session qa video stop --out demo.webm` 停止并保存（当 `--out` 以 `.mp4` 结尾时通过 `ffmpeg` 输出 H.264 MP4）。加上全局选项 `--json` 后，可从 `data.path` 或 `attachments` 中的 `video/webm` / `video/mp4` 附件读取文件的绝对路径。

用 `video start --size 640x480` 指定画面尺寸，`--fps 6` 按每秒 6 帧录制（可选 1–60，默认 25）。WebM 由内置录制器按指定帧率直接保存。已开启 `trace start --screenshots` 时，录像沿用追踪的画面尺寸。`video stop` 报告实际尺寸。

加上 `--cursor` 可在录像和录制期间的截图中显示红色指针、移动轨迹和点击波纹。浮层不拦截点击，不进入可访问性快照，停录时自动移除。光标开关不影响步骤采集。

要在录屏中标注一次操作，把全局选项 `--step` 放在命令前。假设页面上有保存按钮和保存成功提示，可以分别记录点击和验证结果。

```sh
boathook --session qa video start --title '保存草稿' --cursor
boathook --session qa --step '点击保存' click '#save'
boathook --session qa --step '看到成功提示' wait '#saved'
boathook --session qa video mark '检查完成'
boathook --json --session qa video stop --out demo.mp4
```

`--step` 只记录当前录像封存前已确认的操作。页面命令和脚本按主目标页匹配，支持标注的会话操作按会话匹配。未录制或录制的是其他页时，命令照常执行。脚本整体成功、插件配置提交成功后各记一次。`video mark` 直接在当前录像中打点，要求正在录制。标题和标注文案会随成片或回执分享，请勿写入敏感信息。

导出 MP4 或带标注的 WebM 时，停录的 JSON 回执提供两组以秒为单位的时间。`data.actions` 逐条保留步骤和标记，`at` 是触发时间，`t` 是建议抽帧时间。`data.actionTimestamps` 合并相邻候选帧，不能与步骤按下标配对。抽帧时间不保证业务操作已生效。自动提示仅使用命令名或匿名导航事件。时间轴写入失败时，回执会标记 `timelineIncomplete: true`。

录制期间，守护进程将时间轴保存在内存中。显式步骤和标记逐条保留，自动提示最多保留 4,096 条。关闭诊断日志不影响录制。

MP4 内嵌可选的 `title` 和 `boathook_actions` 标签。后者包含版本 `v: 2`、推荐时间 `t` 和 `actions`，条目中的 `k`、`l` 分别对应回执的 `kind`、`label`。WebM 不嵌入时间轴，需要时请保留停录回执。未标注的普通 WebM 省略上述数组。

发行包自带支持 libx264 的 FFmpeg，可直接导出 MP4，同一程序也用于录制 WebM。需要换用其他编码器时，在启动会话前用 `BOATHOOK_FFMPEG` 指定。源码运行时使用 PATH 中的 `ffmpeg`。找不到可执行文件时，录制会继续，可改存 WebM。停录后编码失败时，错误信息会给出 WebM 原片路径，目标文件保持不变。

用 `--annotate` 从新生成的交互元素快照绘制编号。JSON 回执把每个编号映射到元素引用，并返回对应的 `snapshotId`。元素裁剪沿用已选帧。主页面的标注使用快照中取整到 CSS 像素的矩形。帧内元素由驱动返回相对主页面的矩形。图片像素尺寸随设备像素比变化。

```bash
boathook --json --session qa screenshot take --annotate --out controls.png
boathook --session qa screenshot take --out baseline.png
boathook --json --session qa diff screenshot --baseline baseline.png --threshold 0.1 --output diff.png
```

用 `.png`、`.jpg` 或 `.jpeg` 后缀指定截图编码。`diff screenshot --threshold` 设置单个颜色通道的容差，默认 0.1。回执返回变化像素百分比和尺寸差异。制作基准图时请使用相同的视口或元素范围。

### 录制和回放操作

在打开页面前开始录制，让样式表和图片随页面一起保存。在回放界面选中一次操作，就能查看当时的 DOM、截图和网络请求。

```bash
boathook --session qa trace start --screenshots --snapshots
boathook --session qa goto https://example.com
boathook --session qa trace stop --out trace.zip
boathook --session qa trace view trace.zip
```

可执行文件内置了与录制驱动同版本的 Trace Viewer，离线也能回放。省略 `--out` 时，录制文件保存在当前会话的追踪目录中，使用 `trace view --latest` 打开最新一份。

桌面环境下默认打开独立窗口，关窗即停止服务。指定 `--port 9300` 或在无图形界面的机器上运行时，访问命令返回的回环地址，用返回的进程号执行 `kill PID` 停止服务。服务仅提供查看器资源和选中的录制文件。录制内容可能包含私密的页面和网络数据。

### 读取元素

在选中的帧中，使用唯一匹配的 CSS 选择器或当前快照引用。匹配多个元素时请缩小范围，或使用 `element-count` 计数、`extract select` 批量提取。两条命令均可搜索开放的 Shadow DOM。

```bash
boathook --json --session qa get value '#email'
boathook --session qa attr '#email' value
boathook --session qa attr '#email'
boathook --session qa text '#submit'
boathook --session qa html '#submit' --inner
boathook --session qa get styles '#submit' color
boathook --session qa get styles main --accent
boathook --session qa get box '#submit'
boathook --session qa is enabled '#submit'
```

`text [target]` 读取渲染文字。`html` 返回文档，`html TARGET` 包含元素本身，`html TARGET --inner` 只读内部 HTML。原始 HTML 可能包含隐私数据。`attr TARGET` 在 `data.attributes` 中按属性名返回值，保留值里的换行和等号。已遮蔽的值为 `null`，属性名列在 `data.redacted` 中。`attr TARGET NAME` 返回 `data.value`，能区分空字符串、属性缺失（`null`）和已遮蔽（`null` 且 `redacted: true`）。`get value` 读取控件当前值。读取控件值和 `value` 属性时会遮蔽密码、隐藏和文件输入框，以及标记为验证码或支付信息的字段。

`get box` 返回相对主视口的 CSS 像素坐标，已计入子帧偏移，另附帧序号和设备像素比。`get styles` 省略属性名时返回全部计算样式。`is visible`、`is enabled` 和 `is checked` 返回布尔值。隐藏元素的可见性为 `false`，找不到元素则报错。

自定义属性可以直接写成 `--accent`。

### 在子帧内操作

每个标签页分别记住当前选中的帧。运行 `frame list` 查看当前选择。可以按序号、名称、唯一匹配的网址片段选帧，也可以在当前文档中用选择器指定 iframe。

```bash
boathook --session qa frame list
boathook --session qa frame switch --selector '#checkout'
boathook --session qa eval 'document.title'
boathook --session qa snapshot
boathook --session qa wait '#submit'
boathook --session qa frame main
```

DOM 操作和元素等待使用选中的文档。帧被移除后，需要重新选帧或运行 `frame main` 回到主文档。切换后请重新获取快照。导航、整页截图、`run-code` 和插件仍使用整个标签页。

`title` 和 `url` 读取顶层页面。`wait` 和 `assert` 的条件使用选中文档的网址和正文。正文包含判断区分大小写，健康检查中的同类断言也遵循此规则。

### 等待页面条件

`press` 在按键发送完成后返回。需要确认页面变化时，用 `wait` 等待预期的 URL、元素或文字。

每次选择一种等待方式。选择器状态可用 visible、hidden、attached 或 detached，默认为 visible。元素不存在时，hidden 和 detached 均满足。文本按区分大小写的可见正文子串匹配。URL 默认按字面子串匹配，含星号时按整条 URL 的 glob 匹配，星号可跨任意字符。用 `--url-match substring` 匹配字面星号，用 `--url-match regex` 匹配 JavaScript 正则源。加载状态等待针对选中文档的当前状态。`--fn` 在选中文档的主世界求值同步表达式。对于会进入网络空闲的页面，可用 `networkidle`。在 `wait` 前设置全局 `--timeout` 可调整执行预算。

单元素操作、读取、等待和断言遇到多个匹配项会报错。普通选择器匹配不到元素时，隐藏和移除条件可以成立。开始等待时已经失效的 `@ref` 会报错，请重新获取快照。可以等待仍在页面中的原节点消失。`assert element-count` 统计所有匹配项。

```bash
boathook --session qa wait '#summary' --state attached
boathook --session qa wait '#spinner' --state detached
boathook --session qa wait --text 'Welcome back'
boathook --session qa wait --url '**/dashboard'
boathook --session qa wait --load domcontentloaded
boathook --session qa wait --fn 'window.appReady === true'
boathook --session qa wait 250
```

### 保存下载文件

`download` 点击当前帧内的目标并保存新文件。要领取上一步已经触发的下载，请在同一标签页运行 `wait --download`。

```bash
boathook --session qa download '#export' ./report.pdf --expect-type application/pdf
boathook --session qa click '#export-csv'
boathook --json --session qa wait --download ./rows.csv --expect-min-size 1 --expect-max-size 5242880
```

每页保留最近 32 条未领取的下载记录。等待命令领取最早的一条，队列为空时等待下一条。每条只能领取一次，校验失败也会消耗该条记录。关页清空队列。`wait --download` 省略路径时返回浏览器上下文存活期间可用的临时路径。

`download` 跳过点击前的记录。直接链接按网址和重定向匹配，脚本按钮领取该页首次新下载。互不相关的脚本下载请分开标签页执行。两条命令都按字节检查大小，根据浏览器建议的文件名推断 MIME 类型。校验通过后才替换目标文件。需要调整时限时，在命令前设置全局 `--timeout`。

### 精确操作一个元素

可以用 CSS 选择器、最近一次快照中的引用或无障碍名称指定元素。下面以包含保存按钮、邮箱输入框和国家下拉框的页面为例。

```bash
boathook --session qa find role button click --name Save --exact
boathook --session qa fill '#email' ""
boathook --json --session qa fill --name Email --exact 'user@example.org'
boathook --session qa select '#country' --by value US
```

`click`、`dblclick`、`fill`、`focus`、`type`、`select`、`check` 和 `uncheck` 直接接收 CSS 选择器或 `@ref`，也可以改用 `--name NAME` 按名称定位。

`--exact` 能区分 “Save” 和 “Save draft”。多个元素同时命中时会拒绝写入。请改用唯一选择器，或用从 0 开始的 `--index N` 指定目标。元素换序和同文档历史变化后，引用仍指向原节点。刷新页面或替换节点后需要重新获取快照。

用 `""` 清空输入框。输入以短横线开头的字面值时，在值前加 `--`。填写回执只报告长度，不回显输入值。JSON 中的 `data.warning` 会区分长度截断 `value_truncated`、页面改写 `value_changed` 和无法回读 `value_unverified`。下拉框默认匹配值或完整标签。标签重名且对应不同值时，用 `--by value` 指定唯一值。只按标签匹配可用 `--by label`。

### 点击、拖拽和滚轮

```bash
boathook --session qa dblclick '#row'
boathook --session qa click '#menu' --button right --modifiers Shift
boathook --session qa gesture drag '#card' --to '#lane' --steps 12
boathook --session qa hover '#save' --duration 250
boathook --session qa gesture tap '#save'
boathook --session qa mouse move 160 240 --steps 8
boathook --session qa mouse wheel -80 20
```

用 `hover --duration` 控制悬停时长。`gesture tap` 发送真实触摸事件，失败时不会改用鼠标点击。`gesture drag SOURCE --to TARGET` 两端都能用 CSS 或快照引用。

点击和拖拽在当前选中的帧中查找元素。鼠标坐标以标签页顶层视口为基准，单位为 CSS 像素。滚轮在鼠标当前位置派发，参数依次为纵向和横向像素，默认值为 100 和 0。

点击和双击的 `--button` 支持 `left`、`middle` 和 `right`。用 `+` 或逗号组合 `Alt`、`Control`、`Meta` 和 `Shift`，点击结束后临时按下的修饰键会释放。用 `--steps`（1–240 步）调整移动。拖拽失败时先尝试取消拖放，再释放鼠标键。拖拽、触摸或临时按键无法安全释放时，需重开标签页才能继续输入。切换标签只能恢复调度。

### 输入文本与设置勾选状态

```bash
boathook --json --session qa focus '#name'
boathook --session qa type '#name' --delay 30 'abc'
boathook --session qa type '#name' --clear -- '--literal'
boathook --session qa keyboard type 'hello'
boathook --session qa keyboard inserttext '中文'
boathook --json --session qa check '#agree'
boathook --json --session qa uncheck '#agree'
boathook --session qa select '#many' a b --by value
```

`focus` 验证获得键盘焦点的元素，并在 JSON 中返回焦点所在文档。和 `fill`、`select` 一样，`focus`、`type`、`check` 和 `uncheck` 接受选中帧内的 CSS 选择器或快照引用。`type` 默认在字段末尾追加。`--clear` 会先清空字段，`--delay` 按毫秒设置字符间隔。以短横线开头的文本放在 `--` 后面。

`keyboard type` 向当前焦点逐字输入，Chrome 能通过按键输入的字符会产生键盘事件。`keyboard inserttext` 一次插入整段 Unicode 文本，且不产生键盘事件。两个命令都接受一个文本参数。`check` 和 `uncheck` 返回实际勾选状态 `checked` 和是否发生变化 `changed`。控件已处于目标状态时，重复执行不会触发点击。多选下拉框将每个值作为单独的参数传入。所有选项校验通过后才会修改选中值。

### 按页面语义定位元素

`find` 使用当前选中的文档。默认动作是 `click`，也可指定 `fill VALUE`、`check`、`hover` 或 `text`。语义定位要求唯一命中。

```bash
boathook --session qa find role heading text --name 'Order summary' --exact
boathook --session qa find text 'Sign In' click --exact
boathook --session qa find label Email fill 'user@example.org' --exact
boathook --session qa find testid submit-button click
boathook --session qa find nth 0 '.result' text
boathook --session qa find nth 1 '.result' hover
boathook --session qa find nth -1 '.result' click
```

角色名不区分大小写。通过 `--name` 指定的无障碍名称默认按子串匹配，不区分大小写。可见正文 `text` 和关联标签 `label` 默认按区分大小写的子串匹配。加 `--exact` 可匹配完全相同的名称、正文或标签。`find testid` 始终按完整标识匹配，区分大小写。

`find nth` 从当前文档的 CSS 匹配结果中按序号选取元素。序号从 0 开始，负数从末尾倒数，-1 表示最后一项。启用 JSON 输出时，`text` 动作返回 `data.text` 和 `data.truncated`。

### 滚动页面或容器

```bash
boathook --json --session qa scroll down 300
boathook --json --session qa scroll right 90 --selector '#pane'
boathook --session qa scroll bottom
boathook --session qa scroll 40 250
boathook --session qa scrollintoview '#footer'
boathook --session qa scrollintoview @e123
```

相对滚动在选中帧内执行，距离以 CSS 像素计。省略距离时，`scroll up` 和 `scroll down` 移动一屏高度。直接执行 `scroll` 向下滚动 300 像素，横向滚动和指定容器时也默认移动 300 像素。`--selector` 接受 CSS 选择器或元素引用，只滚动命中的容器。JSON 返回带符号的实际位移 `x` 和 `y`、是否发生位移 `scrolled`，以及指定方向是否已到边界 `atBoundary`。到达边界后，重复滚动返回零位移。`top` 和 `bottom` 同时将水平位置归零。

用 `scrollintoview` 将目标通过所在的滚动区域移入视口，支持 CSS 选择器及 `snapshot` 中的元素引用。下一条命令读取的位置已经更新。

### 观察页面操作的结果

```bash
boathook --json --session qa --observe click '#save'
boathook --json --session qa --tab checkout --observe run-code 'async page => { await page.keyboard.press("Shift+Enter") }'
boathook --session qa --tab "$TAB_ID" snapshot
```

`press Shift+Enter` 把组合键发送给当前获得键盘焦点的元素。先核对焦点是否在目标编辑框内。选择标签页不会自动聚焦输入框。在 `run-code` 中可以用 `await page.locator("#editor").press("Shift+Enter")` 指定编辑框。`find` 省略动作时默认点击，只想读取内容时请明确写 `text`。

在导航、点击、表单编辑、上传、按键、滚动、手势、`viewport set`、`eval`、`run-code` 或条件等待命令前加 `--observe`。读取命令和 `wait --download` 保留原输出。

`run-code` 从脚本开始时在选中的标签页收集请求和页面异常。即使脚本打开或聚焦其他页，脚本返回后也只在原页读取一次快照。原页关闭时，保留脚本结果，观察状态为 `failed`。原页的快照无法证明脚本在其他页面做了什么。省略 `--observe` 时，脚本保持原有输出。

顶层 `kind` 为 `action` 时，即使 `ok` 为 `false`，也要检查 `data.action.status`。`not-started` 表示尚未进入输入准备和动作处理，`unknown` 表示动作可能已经生效，请先核对目标再决定是否重试。原错误和退出码保持不变。使用 `--observe` 时，`skipped` 表示没有进行后续页面读取，网络摘要仍可能包含请求。规划前报错或客户端断连时，可能拿不到动作回执。

动作完成后，`data.result` 保留原结果。`data.observation.tabId` 指明实际读取的标签页，点击后跟随新页时读取新页。`data.observation.snapshot` 与 `snapshot --delta` 的 `data` 读法相同。文本用 `-` 和 `+` 标出变更行。读取节点前先看 `data.observation.snapshot.kind`。

- `full` 返回 `nodes`，替换原视图。首次采集、导航、切换视图、树或补丁过大时都会返回完整结果。
- `delta` 返回 `patch`，按顺序应用到上一份 `nodes` 数组。每项包含操作 `op`（`add`、`remove` 或 `replace`）、由从零开始的下标和属性名组成的 `path` 数组。新增和替换还会提供 `value`。
- `unchanged` 省略 `nodes` 和 `patch`，沿用上次的树和引用。

收到后两种结果时，先用 `tabId`、`baseSnapshotId` 和 `baseRevision` 核对手中的视图，再保存新的 `snapshotId` 和 `revision`。其他客户端也可能更新本页。版本不符时只运行普通 `snapshot` 重新取全量，避免重复执行动作。下一次操作可传入最新 ID，例如 `boathook --json --session qa --snapshot-id "$ID" --observe click '#save'`，让过期请求在执行前被拒绝。

观察阶段最多使用剩余执行时间中的 5 秒，其中网络摘要最多等待 1.5 秒，列出未结束的请求、失败请求和页面异常。控制台和网络历史仍可单独查询。

`data.observation.network.requestIds` 列出观察窗口内该页发起的前 20 个 HTTP 请求 ID。`requests` 是总数，`truncated` 表示是否省略了 ID。观察超时时也会保留已收集到的摘要。历史淘汰前，在同一页用 `network request-body ID` 和 `network response-body ID` 核对详情。窗口内可能混入后台请求，延迟请求可能落在窗口外。即使 `settled` 为真，也应核对目标对象和保存后的值。

如果动作已完成，观察状态为 `busy`、`failed` 或 `timeout`，先用 `tab list` 核对 `data.observation.tabId`。仅在原观察页仍打开时运行 `boathook --session qa --tab "$TAB_ID" snapshot`。确认目标页已关闭时，`data.observation.error.code` 为 `TAB_GONE`。页已关闭或无法确认时，按业务标识只读核对结果，避免重复提交。

### 恢复会话

关掉终端后，Chrome 仍在运行。达到闲置停机期限时会话自动关闭，也可以手动执行 `session stop`。两种方式都会保存用户资料和标签页地址。用同一个名字启动时，boathook 会重新打开这些网址，恢复标签页名称、ID 和当前选择。停止前请先保存页面中尚未提交的内容。

```bash
boathook session stop qa
boathook session start qa
boathook --session qa tab list
```

<details>
<summary>命名规则、弹出页和对话框</summary>

- 会话名和模板名限 1 至 64 个 ASCII 字符。首位用英文字母或数字，后续还可以用点、短横线和下划线。标签页名称沿用这些规则，区分大小写，在会话内唯一。序号仅用于展示，`t-` 前缀留给自动生成的 ID。
- `tab list` 列出从 1 开始的序号、ID、名称、上次加载时的标题、网址和当前页标记。列表直接读取已登记的信息，未知标题在 JSON 中为 `null`。要读取实时标题，请执行 `title`。收到命令时，boathook 把 `--tab NAME` 解析为 ID。改名保留 ID，排队期间目标页关闭则返回 `TAB_GONE`。省略 `--tab` 时，轮到命令执行才确定当前页。
- `--json --llms-full` 中的 `scope` 表示调度范围。`sessionWhen` 指出哪个参数会让页面命令改为独占会话，例如 `reload --hard` 的 `hard`。`target` 说明选页规则。`required` 要求提供 `--tab`，`page` 默认选择当前页，`inventory` 只校验指定页，`session` 拒绝 `--tab`。条件目标在指定字段启用时取 `present`，否则取 `absent`。若 `enabledByDefault` 为真，省略该字段也取 `present`。例如，给 `seo` 或 `responsive` 指定网址后，请去掉 `--tab`。
- `tab list` 和 `video status` 等查询会检查 `--tab` 指定的页是否存在，仍返回整个会话的状态。`offline on` 等无需页面的会话写操作会在生效前拒绝 `--tab`。两类命令均拒绝 `--snapshot-id` 和 `--input-hold`。
- 写入 Cookie 或 localStorage 时，选页用于确定来源，其他同源页面也能读到变更。脚本独占会话，即使写入其他页，也只观察起始页。
- 网页弹出的新窗口会登记为未命名标签页。`tab list` 显示来源页。直接或通过 `find` 在当前页执行 `click` 时，只有 Chrome 确认了一次用户手势、唯一新页准备完成且期间未重新选页，才跟随新页。直接或通过 `find` 执行 `check` 都保留原选择。显式 `--tab`、多个候选、延迟或归属不明确的弹窗均保留原选择。切换后请在新页重新获取快照。
- 点击开窗时，JSON 回执的 `action.tabId` 标明来源页，`openedTabIds` 列出已登记的新页，`activeTabId` 标明最终的 CLI 当前页。晚到的新页可用 `tab list` 查看。用 `tab switch` 同时切换 Chrome 前台和 CLI 当前页。
- `tab close` 默认关闭当前页，也可以用 `--tab 名称` 或 `--tab ID` 选页。关闭当前页后会选中下一页，关闭末页则选中前一页。空会话保持为空，直到新建标签页或在启动时指定网址。
- 原生弹窗默认手动处理。用 `boathook --session qa --tab "$TAB_ID" dialog auto-accept`、`dialog auto-dismiss` 或 `dialog auto-off` 设置该页后续弹窗的策略。自动接受和拒绝都会让 alert 继续。接受 confirm 返回 `true`，接受 prompt 提交默认值，接受 beforeunload 允许离开页面。拒绝 confirm 返回 `false`，拒绝 prompt 返回 `null`，拒绝 beforeunload 取消导航。策略在标签页存活期间有效，重建标签页后恢复默认。用 `dialog status` 查询当前策略。
- 内置页面操作遇到原生弹窗时，先返回 `kind: "waitingForDialog"`，`data` 中含 `actionId`、`tabId` 和 `dialogId`。原动作继续占用该标签页。在同一终端运行 `boathook --json --session qa --tab "$TAB_ID" dialog accept --dialog-id "$DIALOG_ID"`，也可以用 `dialog dismiss` 拒绝。输入框的答复文字放在 `accept` 后。省略标识时，只答复命令到达时该页正在等待的弹窗。
- 答复后会收到下一次等待或原动作的执行结果。最后一次有效答复决定输出格式。即使原动作以文本模式发起，在答复命令上加 `--json` 也能拿到结构化结果。等待期间和完成后 60 秒内，可用 `dialog status --action-id "$ACTION_ID"` 查询状态。查询的 `kind` 始终是 `result`，即使 `data.waitingForDialog` 为 `true`。完成后只保留状态。内置页面动作超时时，boathook 会拒绝该动作正在等待的弹窗。结果未知时请先检查页面，避免重复提交。
- `run-code` 的 Worker 退出时，未处理的弹窗保留在原标签页，超时或断连也一样。新的页面操作遇到已有弹窗会返回 `DIALOG_OPEN`，并提示标签页和弹窗 ID。先用 `boathook --session qa --tab "$TAB_ID" dialog status` 查看内容，再在该页接受或拒绝。答复后，网页里已经执行到一半的代码可能继续运行，已终止的 Worker 不会恢复。

</details>

<details>
<summary>存储、关停与异常恢复</summary>

- 默认状态目录为 `~/.boathook`。设置 `BOATHOOK_STATE_DIR` 可以隔离运行数据，设置 `BOATHOOK_CHROME_EXECUTABLE` 可以为新会话指定 Chrome。
- `boathook session status qa` 显示当前命令和已运行时间。用 `boathook session restart qa` 重启会话。改名时，先停止会话，执行 `boathook session rename OLD NEW`，再用 `boathook session start NEW` 恢复。
- `session stop` 会取消正在执行的命令，留出收尾时间，并检查 Chrome 是否已释放用户资料。JSON 回执中 `checkpoint` 为 `saved` 表示已保存最新标签页，为 `retained` 表示沿用上次保存的结果。正常关停时若写入失败，会话会保持运行，方便重试。暂时无法打开的网址会保留到下次启动。
- 正常退出时，先释放页面和上下文的插件资源，再关闭 Chrome。插件释放失败时，`session stop` 返回 `STOP_FAILED`。确认浏览器已释放资料后，JSON 的 `data` 包含 `state`、`checkpoint` 和 `issues`，每项标明插件 ID、作用范围和可用的标签页 ID。异常详情保留在 `daemon.log` 中。

</details>

## 查找闲置会话

```bash
boathook session list
boathook session status qa
boathook session logs qa --out diagnosis.zip
boathook --json session list --idle 7d
```

`LAST USED` 使用带毫秒的 ISO 8601 UTC 时间戳。启动浏览器、执行操作和操作结束都会更新时间。列出会话或标签页、查看状态和停机不会刷新它。多个标签页同时执行时取最近的时间，系统时钟回拨也不会让记录倒退。参数校验失败、排队时取消、用 `plugin headers list` 检查配置都不会续期。

查看 `viewport get`、`throttle status`、`frame list`、`intercept list`、`console`、`network requests`、`network request` 和 `network frames` 也不会续期。使用 `--clear` 清除记录会更新时间。

`--idle` 和 `--older-than` 均接受整数分钟（`30m`）、小时（`24h`）或天（`7d`）。一天固定按 24 小时计算，跨夏令时切换也一样。

`--idle 7d` 列出至少 168 小时未使用的会话。加上 `--running` 可限定运行中的会话。正在执行命令、状态不确定或没有使用记录的会话都会排除。未知时间在终端显示为 `-`，JSON 返回 `lastUsedAt: null`。查询只列出候选项。删除前请重新确认，已停止的会话可用 `boathook session remove NAME --yes` 删除。

### 编辑全局配置

单项配置可以直接改。下面把新会话的命令超时设为 45 秒，读回确认，再移除这项设置。

```sh
boathook config global show
boathook config global set commands.timeout=45s
boathook config global get commands.timeout  # 45s
boathook config global unset commands.timeout
```

- `show` 列出已保存的设置，`get` 读取单项。给 `get` 加全局参数 `--json` 后，可用 `data.configured` 区分未设置和显式设置为 `false`。对于 `browser.proxy`、`session.startUrl`、`login`、`environments` 和 `plugins`，两条命令只显示是否配置。查看会话实际生效的值用 `boathook --session qa config inspect`。
- 字符串可直接写，例如 `language=zh-CN`。其他类型使用 JSON，例如 `browser.headed=false` 或 `session.maxConcurrentInstances=5`。数组和对象整项替换。敏感值建议从标准输入读取，避免写进命令历史。例如 `boathook config global set browser.proxy=- < proxy.json`，文件里只放代理对象。
- `set` 和 `unset` 保留其他字段和无关的注释，校验整份文档，自动核对修订号。内容没变就不增加修订号。遇到 `STORAGE_CONFLICT` 时先读取最新值，再决定是否重新修改。已有会话保留启动时的快照，包括 `commands.timeout`。

备份或批量修改时，先导出完整文档，编辑文件，再用导出回执里的 `data.revision` 应用。以下命令假设当前目录在状态目录外，导出的修订号为 `7`。

```sh
boathook --json config global export --out ./settings.jsonc
# 编辑 settings.jsonc，将 7 替换为刚才导出的修订号
boathook --json config global apply ./settings.jsonc --if-revision 7
```

- 导出保留 JSONC 原文和注释，可能含代理或插件凭据。只能在状态目录外新建私有文件（`0600`）。妥善保存，用完后删除不再需要的副本。未配置时导出 `{}`，修订号为 `0`。
- `apply` 校验后整份替换。把文件名换成 `-` 可从标准输入读取。其他人已经保存时返回 `STORAGE_CONFLICT`。导出到另一个新文件，合并自己的编辑后用新修订号提交。`STORAGE_BUSY` 表示暂时有锁冲突，先核对当前状态。回执不打印配置内容。
- 默认状态目录为 `~/.boathook`，可用 `BOATHOOK_STATE_DIR` 另选本机私有目录。每个状态目录使用一个 `boathook.db`，共四张表。`settings` 分列保存全局 JSONC 和自动回收登记，`sessions` 保存会话生效配置、标签和最后使用时间，`session_runtime` 保存启动预留、进程身份、套接字路径和通信令牌，`templates` 管理模板版本和登录草稿。配置导出只包含全局 JSONC。
- 会话各自核对写入修订，共享数据库的短写事务。持锁超时后，写入返回 `STORAGE_BUSY`。核对当前会话和配置状态后再重试。
- **旧版 JSON 数据**由[发行包安装器](#升级已安装的版本)在原目录一次性迁入 SQLite。日常命令只读写当前格式。
- 数据库不可读时，保留目录，先用 `session logs` 取证。显式 `session stop` 能验证实例身份时仍可停机，`checkpoint: retained` 说明未写入新标签。不要把该回执当成备份成功。

```text
~/.boathook/                        # 默认状态目录
├── boathook.db                     # 本机私有数据库，四张表
├── backups/                        # 首次需要备份时创建的私有目录
│   ├── legacy.tar                  # 首次从 JSON 迁移前的原始数据归档
│   └── previous.db                 # 最近一次成功的结构升级前的数据库
├── sessions/                       # 所有会话
│   └── <key>/                      # 由会话名得到的目录键
│       ├── profile/                # Chrome 用户资料和登录态
│       ├── artifacts/              # 首次保存截图等产物时创建
│       ├── daemon.log              # 会话诊断日志
│       ├── daemon.sock             # 本机通信套接字
│       └── daemon-instance.json    # 应急停机用的实例 ID 和 PID
├── templates/                      # 登录模板
│   └── <version>/                  # 该版本的 Chrome 用户资料
├── locks/                          # 跨进程文件锁，改名和删除会话后保留
├── plugins/                        # 按需创建的用户插件目录
├── cache/                          # 共享扩展代码、包缓存和回收日志
└── releases/                       # 安装的发行版本
```

可选目录按需创建。套接字物理路径超过 100 字节时，只有套接字改用 `/tmp/boathook-<uid>/` 下的私有短路径。正常停机清除套接字、`daemon-instance.json` 和对应的运行登记。数据库不可读时，`session stop` 用该文件中的实例 ID、进程号和会话地址核实本机进程身份，确认后才发出停机信号。该文件不含通信令牌。模板改名只更新数据库记录。

### 输出语言

boathook 默认使用英文。执行 `boathook config global set language=zh-CN` 即可使用简体中文帮助和提示。执行 `boathook config global unset language` 可切回英文。脚本继续使用原有参数、JSON 字段和错误码。

### 会话实例和模板上限

通过全局配置设置上限。每个状态目录单独计数。以下是内置默认值。

```json
{
  "session": { "maxConcurrentInstances": 20 },
  "template": { "maxSavedCount": "unlimited" }
}
```

- `session.maxConcurrentInstances` 统计启动中、运行中和关停中的会话实例，也包含模板登录和登录校验的临时会话。`session list` 和 `session status NAME` 会将已占用名额、尚未就绪的会话显示为 `starting`。会话停机后释放名额并保留资料。重启运行中的会话会沿用原名额。
- `template.maxSavedCount` 按已保存的模板名称计数。更新或改名沿用原名额。达到上限后可以保留草稿，等有名额再保存。
- 两项均接受正整数或 `"unlimited"`，省略时使用内置默认值。修改在下一次启动或保存模板时生效。调低上限会保留已有实例和模板。

### 自动停机和删除

全新安装后，普通会话**闲置 1 天自动停机，累计闲置满 7 天后永久删除**。两项都从 `LAST USED` 起算。假设周一上午 9 点完成最后一次操作，周二上午 9 点关闭 Chrome，下周一上午 9 点达到删除条件。自动停机和查看状态都不会刷新时间。中途重新启动浏览器会重新计时。

发行包安装器和 `setup.sh` 在全新安装时写入以下全局设置。同一状态目录中的所有调用者共用这些设置。重装和升级保留原值。若已有会话目录或命令入口但没有全局配置，安装器会提示并保持未配置，不会替已有会话启用自动删除。浏览器部分见 [Chrome 启动参数](#chrome-启动参数)。

```jsonc
{
  "language": "en",
  "browser": {
    // 改为 [] 可保留 Chrome 的本地网络访问检查。
    "args": ["--disable-features=LocalNetworkAccessChecks"]
  },
  "session": {
    // 两个时间都从最后一次使用起算。注释掉哪条，就关闭哪条。
    // 闲置 1 天后关闭 Chrome，保留会话资料。
    "stopIfIdleFor": "1d",

    // 闲置满 7 天后永久删除会话。如果 Chrome 还在运行，会先正常关闭。
    "deleteIfIdleFor": "7d"
  }
}
```

- 任一规则可设为 `"unlimited"` 显式关闭。在全局配置中省略该规则也会关闭它。会话可设 `"unlimited"` 覆盖继承的停机期限。
- 期限填正整数加 `m`、`h` 或 `d`，停机还支持秒数，如 `"90s"`。期限先后不限。例如停机设为 `7d`、删除设为 `1d`，闲置满 1 天就会关闭 Chrome 并删除会话。两项同时到期也会删除。
- 普通会话每次启动时读取 `session.stopIfIdleFor`。单个会话可在[会话配置](#会话配置与插件)里指定该值。停机前会等正在执行的操作收尾。只有全局配置能启用自动删除。
- 删除会永久清除对应会话的登录资料、标签页记录和会话内取证文件，保留原登录模板和草稿。可先用 `boathook session list --idle 7d` 查看符合闲置条件的会话。

运行时，最后使用时间只保存在会话进程内。正常停机时，boathook 关闭浏览器，将最后一次活动时间写入状态目录下 `boathook.db` 的对应会话记录，再释放会话。重开浏览器前会撤销这份记录。`session reseed` 更换资料后重新计时，改名保留原时间。

**异常退出。** 会话进程能完成异常收尾时，记录退出时间。进程被强杀、机器断电或写盘失败时，最后使用时间可能显示为未知。启用自动删除后，清理进程首次确认会话进程和 Chrome 都已退出、没有重启操作时，将这次确认的时间写入 `boathook.db`，此后扫描不会刷新它。清理进程忽略日志时间。例如删除期限为 7 天时，从首次确认起满 7 天才可删除。

开启自动删除后，启动、重启普通会话或更换资料时，同一状态目录共用一个清理进程。重启机器后，首次 `session start` 或 `session restart` 可恢复检查。升级时安装器等当前检查结束，再将清理交给新版。清理进程每次最多等待一分钟。到期后会先请求仍在运行的空闲会话正常关停，复查规则、停机时间记录和资料占用情况后再删除。状态不明或操作仍在收尾时会跳过。

配置格式错误或读取失败时，清理进程暂停删除，每分钟重试，修复后自动恢复。关闭删除规则或没有待回收会话时，进程退出。日志位于状态目录的 `cache/retention.log`。

**日志轮转。** 每个会话的 `daemon.log` 和共用的 `cache/retention.log` 达到 10 MiB 时轮转，各保留三份历史，`.1` 最新，`.3` 最早。两次检查之间集中写入可能略超阈值，重开时会计入已有文件大小。删除会话时一并清除它的日志历史，保留共用清理日志。截图、Trace 和视频各自的保留规则独立生效。

**离线诊断。** 用 `boathook session logs qa --out diagnosis.zip` 导出当前保留的会话事件。即使 daemon 已退出、`boathook.db` 已损坏，也能按原会话名导出。输出必须是新文件，只有当前用户可读写。

- `events.jsonl` 用 `instanceId` 区分每次启动，用 `traceId` 关联同一命令的排队、执行、响应和超时收尾。可以查看就绪时的版本、Chrome 断连、停机原因和监督线程超时。缺少退出记录时，无法仅凭最后一条命令推断崩溃原因。
- `summary.json` 统计导出的事件、忽略的行、跳过及截断的文件。每个日志文件最多读取末尾 10 MiB。轮转、日志级别或突然掉电都可能让记录不完整。没有可识别事件时返回 `NO_SESSION_LOGS`。
- 归档仅保留预定义字段，省略原始文本、参数、脚本、网址、配置、浏览器资料和共用的清理日志。插件命令统一记为 `plugin`。分享前请检查命令名、时间和版本信息。

`session list` 遇到无法核验的记录时仍显示其他会话。故障行显示 `unknown`，JSON 中标记 `SESSION_RECORD_UNREADABLE`。无法确认名称时，`@` 后的目录 ID 仅供定位。标签检查点保存在 `boathook.db` 中。检查点损坏时，启动会拒绝恢复并保留原记录，不会自动备份或重置。请先保留现场，从可信备份恢复数据。

## 复用登录态

把示例网址换成自己的登录页。在模板草稿中完成登录，核对账号后再保存。

```bash
boathook template login work \
  --url https://staging.example.com/
boathook --draft work snapshot
# 完成登录后再继续
boathook template save work
boathook session start regression --template work
```

新会话只在首次创建时复制模板。以后更新模板，已有会话仍使用各自的浏览器资料。请像保管凭据一样保管这些资料。重开时若资料目录缺失，boathook 会拒绝启动。请恢复原目录，或使用可信模板显式重置会话。

删除模板时若收到 `TEMPLATE_CLEANUP_PENDING`，原登录资料可能仍在磁盘上。请修复目录权限，再执行 `boathook template remove NAME --yes` 继续清理。清理完成前保留原名称，仍可保存其他名称的模板。

已有 Playwright 的 `storageState` 文件或 `auth-state save` 导出的 JSON 时，可以直接传给 `--from`。这个参数也接受包含 `Default/` 的 Chrome 用户数据目录副本。

```bash
boathook template save work --from ./auth.json --url https://staging.example.com/
boathook session start regression --template work
```

模板会私密保存 Cookie 和 localStorage，保存后即可删除源文件。新会话在首次导航前载入这些数据，重开时保留会话自己的修改。替换已有模板时加 `--replace`。配置了 `login.check` 时，只有通过校验才会保存新版本并标记为 `ready`。未配置校验时状态为 `unchecked`。输入无效或校验失败时保留原版本。

用 `boathook template login work` 继续未完成的草稿，也可以加 `--url` 补登其他站点后再保存。默认入口仍是首次指定的网址。用 `boathook template rename OLD NEW` 为已保存的模板改名。

## 组合页面检查

在已启动的 `qa` 会话中打开页面、检查标题并截图。用 `&&` 在任一命令失败时停止。

```bash
boathook --session qa goto https://docs.github.com && \
  boathook --session qa assert visible h1 && \
  boathook --session qa screenshot take
```

每条命令独立排队和计时，其他客户端的命令可以穿插执行。需要在一次调用中完成多步操作时，使用 `run-code`。由调用脚本或 CI 编排多个会话、处理退出码和汇总 `--json` 回执。

[GitHub Action](.github/actions/boathook/action.yml) 的 `args` 接收命令参数 JSON 数组，`config` 接收会话 JSON 字符串。

`form --data` 在首次输入前定位并检查所有字段。如果页面在输入期间发生变化，命令可能中途失败，已写入的字段会保留。重试前请先核对页面。

### 检查无障碍与保存截图

```bash
boathook --session qa a11y audit main --standard wcag2aa
boathook --json --session qa --tab checkout a11y audit
boathook --session qa screenshot take
boathook --session qa screenshot list
```

审计使用 axe-core 检查目标标签页和同源 iframe，不检查跨域 iframe 或其他标签页。JSON 中 `coverage.crossOriginFrames` 为 `not-checked`，文本也会提示这一限制。WCAG 标准包含对应版本的较低级别。JSON 分别返回 `violations` 和 `incomplete`，包括规则详情、受影响的 `nodes`、`target` 选择器、HTML 和说明；`summary.incomplete` 是需要人工检查的规则数。文本也会标明需人工检查的规则。自动检查不能证明完全符合 WCAG 或键盘操作可用。

### 复制、粘贴与上传文件

```bash
boathook --session qa clipboard write '示例文本'
boathook --json --session qa clipboard read --text
boathook --session qa --tab checkout clipboard copy
boathook --session qa --tab checkout clipboard paste
boathook --session qa --tab checkout upload '#files' first.txt 'second document.txt'
```

剪贴板默认保存在具名会话的内存中，同一会话的标签共享。停止会话后这份文本会被清除。`clipboard read` 默认只返回文本元数据，加 `--text` 可读取内容。复制读取所选文档的实际选区。粘贴向该文档当前获得焦点的编辑区域派发纯文本粘贴事件。页面允许默认动作时由浏览器插入文本，页面取消事件时由它自己的处理器决定如何插入。

加 `--system --origin https://example.com` 可通过 Chrome 访问指定来源的系统剪贴板。所选文档来源必须一致，Chrome 必须已经授予对应权限。访问失败会返回错误。

上传接受选择器或当前快照引用。传入多个文件时，目标输入框需支持多选。相对路径按命令调用目录解析，文件按给定顺序传入。

### 在选定标签页运行 Playwright 代码

用 `eval` 读取当前文档，包括选中的 iframe。`run-code` 使用整个标签页的 Playwright Page。内联 JavaScript 可传一段用引号包住的表达式、显式返回结果的多条语句，或一个接收 page 的函数。

```bash
boathook --session qa eval 'document.title'
boathook --session qa run-code 'async page => await page.title()'
boathook --session qa run-code 'await page.title()'
```

用 `--filename` 指定默认导出函数的 JS 或 TS 项目模块。将下面的代码保存为 `links.ts`。

```ts
export default async function ({ page }) {
  return page.getByRole("link").count()
}
```

```bash
boathook --json --session qa \
  run-code --filename ./links.ts
boathook --json --session qa \
  screenshot take --out page.png
```

项目模块可以导入依赖，默认导出的函数接收 `{ page, context, input, args, signal }`。内联代码也可直接使用这五个变量。内联代码与 `--filename` 二选一。相对路径按调用目录解析。通过 `--input-json JSON`、`--input FILE` 或标准输入 `--input -` 传入 JSON。`--` 后的参数原样传给 `args`。把 `signal` 交给支持取消的操作，便于显式停止会话时协作收尾。

每次执行 `run-code` 都会新建一个 Bun Worker。请在返回前等待需要的回调。脚本中的全局变量、事件监听器和路由处理器只在本次调用内有效。Worker 退出时，boathook 会中止仍在等待脚本路由处理器应答的 HTTP 请求。已经放行的请求仍可能完成。命令超时可能让脚本来不及执行 `finally`。如需在脚本里捕获 `TimeoutError`，请给具体的 Playwright 操作设置更短的超时。

## 在一个会话中连续执行命令

用 `batch` 复用 CLI 进程。每行发送一个由参数字符串组成的 JSON 数组，省略可执行文件名。指定 `--json` 后，每行返回一份与单次调用相同的 JSON 回执。客户端可以先读取快照，再把其中的 ref 写入下一行。

```bash
boathook --json --session qa --timeout 5000 batch <<'END'
["title"]
["--timeout","10000","snapshot","-i"]
END
```

在外层用 `--session NAME`、`BOATHOOK_SESSION` 或 `--draft NAME` 选择目标，并选定输出格式。`--tab`、`--snapshot-id`、`--input-hold`、`--step` 和 `--observe` 写在对应行的命令前。外层 `--timeout` 对每条命令分别生效，行内可以覆盖。两处均省略时沿用命令原有时限。

输入采用 UTF-8，每行最多 1 MiB。末行可直接以文件结束符收尾。空输入、空行或无效数组会报错。只接受浏览器命令和已启用的插件动作。本机管理命令、帮助、嵌套批次、`eval --stdin` 和 `run-code --input -` 均不可用。可以直接传入表达式或脚本输入，也可用 `--input FILE` 传入脚本数据。

发送输入时同步读取标准输出。CLI 写完当前回执后，`ok: true` 才提交下一行。`ok: false` 立即停止，退出码与单独执行这条命令时相同。每行独立排队、选页，其他客户端可在两行之间操作。已完成的修改会保留。断连或超时后，先核对页面或服务端状态，切勿整批重放。

另一个客户端可以在 `focus` 和 `press` 两行之间执行 `tab switch`，也可以改变同一页的焦点。指定 Tab ID 只能固定页面。需要连续执行时，在一条脚本中定位编辑框并按键。

例如，首行脚本关闭 A 后，即使观察失败，预先发送的下一行 `press` 仍可能在当前页 B 执行。要限定在 A，请在每一行用 `--tab` 指定 A 的原 ID。后续写入依赖快照、焦点或弹窗答复时，先读回执并核对目标，再发送下一行。

## 读取 JSON 回执

全局选项放在命令前。用 `boathook --json --llms-full` 获取命令目录，用 `boathook --json help intercept add` 查看具体动作，用 `boathook --json --session qa --llms-full` 列出包含当前会话插件的目录。全局选项记录在 `data.globals` 中，各动作的选项记录在各自的 `flags` 或参数定义里。插件也可以在完整动作名后声明自己的选项。

```bash
boathook --json --session qa click '#save'
```

```json
{"ok":true,"kind":"result","command":"click","session":"qa","data":{"clicked":true,"target":"#save","button":"left","clickCount":1}}
```

这条回执确认点击已执行。要确认保存成功，还要查对应请求或回读保存结果。

使用 `--json` 时，单条命令和 `batch` 每行都返回 `command`、`ok` 和 `kind`。`ok` 表示本次调用是否完成了当前必须交付的内容。`true` 对应单条退出码 0，`false` 对应非零退出码和顶层 `error`。按顶层 `kind` 读取 `data`。

| `kind` | 如何读取 |
| --- | --- |
| `result` | 按命令读取结果。脚本或插件返回的 `false`、`null`、`{ "ok": false }` 和同名 `action` 字段都是数据。`a11y audit` 生成报告即成功，需另读发现和检查范围。显式断言不满足时 `ok` 为 `false`。 |
| `action` | `data.action.status` 表示动作进度，完成后从 `data.result` 读取原值。可选观察失败本身不改变 `ok`。若动作已完成但必要的恢复步骤失败，仍保留 `completed` 和原值，`ok` 为 `false`。 |
| `waitingForDialog` | `ok: true` 表示已交接弹窗，原动作仍在等待。用 `data.tabId` 和 `data.dialogId` 答复，用 `data.actionId` 跟踪原动作。 |

`eval` 和 `run-code` 返回字符串时，普通回执从 `data.text` 读取，动作回执从 `data.result` 读取。空字符串也是有效值。

截图、录像、trace 和插件文件列在 `attachments` 中，每项含 `name`、`path` 和 `contentType`。失败时也可以读取已生成的附件。

从 v9.5.0 更新脚本时，重点检查以下字段。

- 成功和失败都按完整 `command` 匹配，例如 `intercept add`、`network request` 和 `plugin timing timing`。参数值不进入命令名。帮助返回 `command: "help"`，查询的路径见 `data.commands`。只能识别命令组时，错误回执保留组名。根命令未知或解析全局参数失败时用 `boathook`。
- 原来从 `data.text` 解析操作提示的脚本，改为直接读取结果字段。固定 HTTP 响应看 `data.action`、`data.pattern` 和 `data.status`，表单看 `data.filled`，录制状态看 `data.recording`，保存 PDF 和 trace 后看 `data.path`。截图和录屏读取 `data.path` 和 `attachments`。`ci init` 返回 `path` 和 `requiredVariables`。这三条命令已去掉重复的展示文本。
- `title`、`url`、`html` 和 `text` 读取 `data` 里的同名字段。两种 HTML 模式都用 `data.html`。HTML 和渲染文字（含 `find` 的 `text` 动作）超过 50,000 个 UTF-16 码元时，`data.truncated` 为 `true`。截断时保留完整代理对。脚本和插件可自行定义返回值。
- 遇到 `ok: false` 时，按 `error.code` 和进程退出码处理。断言失败时还可以读取 `data`。`vrt check` 读取 `data.failCount`。`assert` 读取 `passed`、`expected` 和 `actual`。值不匹配时 `error.details.reason` 为 `MISMATCH`。读取失败时 `actual` 为 `null`，原因由 `reason` 标明。页面文字断言用 `text` 保留查找内容，比较结果为布尔值。元素文字断言比较完整文本，只截断回执里的 `actual`。
- `api-assert` 读取 `data.assertions[]` 中的 `kind`、`passed`、`expected` 和 `actual`。`error.details.failedAssertions` 列出从 0 开始的失败项下标。耗时用毫秒，大小用字节。响应头缺失返回 `null`，空值返回 `""`。正文包含检查比较布尔值，读不到正文时返回 `actual: null` 和 `reason: "BODY_UNAVAILABLE"`。成功解析正文后，Schema 检查最多列出三条问题的代码和分段路径，用 `issueCount` 表示问题总数、`truncated` 表示是否截断。
- 中英文共用 `seo` 的检查标识 `category` 和 `name`、`a11y audit` 的规则 ID，以及 `benchmark` 的目标字段 `metric`、`operator`、`thresholdMs` 和 `exclude`。SEO 标题预览用 `truncated` 标明是否截断。模板草稿的 `draft.resume` 保留可执行的命令语法。若 `template save` 保存成功但清理失败，`data.warnings[]` 会列出 `loginSession` 和 `LOGIN_CLEANUP_FAILED`，可先检查对应会话。

本机、浏览器和插件命令共用一套选项写法。长选项可用帮助中的 `--http-only` 或对应字段名 `--httpOnly`。布尔选项支持 `--interactive`、`--interactive=true`、`--interactive=false` 和 `--no-interactive`。命令显式声明的 `--no-` 开头的选项优先。只有列表选项可重复传入，混用别名也算重复。命令支持 `--` 时，分隔符之后的内容按原文传入。

## 会话配置与插件

插件按需安装。例如，[headers](packages/headers/README.zh-CN.md) 可以给单个会话设置请求头。省略域名过滤条件时，规则对该会话访问的所有主机生效。

`plugin list` 列出本机已安装的插件，选择会话后列出该会话启用的插件。`plugin install` 接受包名、本地目录或 `.tgz` 归档。从 registry 安装时读取 `.npmrc` 中的 npm 设置，包括 scope 对应的 registry 和身份验证配置。安装过程禁用生命周期脚本。启用和停用插件需要选择会话。`--observe` 和 `--input-hold` 仅用于支持它们的内置页面动作。

```bash
boathook plugin install @boathook/headers
boathook session start preview --plugin headers
boathook --session preview \
  plugin headers set x-debug-mode preview
boathook --session preview \
  plugin headers list
```

安装私有插件时，在 `~/.npmrc` 或项目的 `.npmrc` 中为对应的 scope 指定私有源。Token 从环境变量读取，授权范围限定到该源的主机和路径。

```ini
@acme:registry=https://registry.example.com/npm/
//registry.example.com/npm/:_authToken=${NPM_TOKEN}
```

设置好 `NPM_TOKEN` 后，执行 `boathook plugin install @acme/my-plugin@latest` 即可安装或更新插件。其他 scope 继续使用各自配置的源。

启动时用 `--plugin ID` 或 `--config path.json` 选择插件。运行中用 `--session NAME` 配合 `plugin enable ID` 或 `plugin disable ID` 启停插件。插件配置变更会保存到会话。[插件 SDK](packages/plugin-sdk/README.zh-CN.md) · [运行页面计时示例](#运行页面计时示例)

### 运行页面计时示例

安装仓库依赖并准备好 Chrome 后，在仓库根目录执行以下命令。第二条命令将[示例源码](examples/plugin-example.ts)和依赖的 SDK 打成一个独立的 JavaScript 文件，供编译后的 CLI 加载。

```bash
bun run build
bun build examples/plugin-example.ts --target=bun --outfile=dist/timing-plugin.mjs

printf '%s\n' '{"plugins":[{"id":"timing","entry":"./dist/timing-plugin.mjs"}]}' |
  ./dist/boathook session start timing-demo --url https://example.com/ --config -
./dist/boathook --json --session timing-demo plugin timing timing
./dist/boathook session stop timing-demo
```

命令返回当前页面地址、以毫秒计的导航耗时，以及以字节计的传输大小。

### 继承与替换

[全局配置](#编辑全局配置) 可以为所有会话设置默认值。`language`、`session.maxConcurrentInstances`、`session.deleteIfIdleFor` 和 `template.maxSavedCount` 只在全局配置。语言在下一条命令生效，删除规则在下一轮清理时生效，上限在下一次启动或保存模板时生效。其余设置允许会话覆盖。

```bash
# 新会话闲置 90 秒后停机，其余设置继承全局
printf '%s\n' '{"session":{"stopIfIdleFor":"90s"}}' | boathook session start qa --config -
boathook session restart qa                     # 保留 90 秒
printf '%s\n' '{}' | boathook session restart qa --config -  # 清除所有会话覆盖
boathook --json --session qa config inspect
```

会话文件和全局配置使用相同的嵌套字段。可以将以下配置保存为 `qa.json`，执行 `boathook session start qa --config qa.json`。

```json
{
  "browser": { "headed": false, "args": [] },
  "session": { "startUrl": "https://example.com", "stopIfIdleFor": "90s" },
  "commands": { "timeout": "25s" },
  "artifacts": { "retention": { "screenshots": "1d" } }
}
```

- **提供 `--config`** 时，`start` 和 `restart` 用指定文件或标准输入（`-`）中的严格 JSON 替换全部会话覆盖。没写的项重新取全局值，全局也没写则用内置默认。保留登录资料和标签页恢复记录。先用 `boathook config validate qa.json` 检查同一份配置。
- **不提供 `--config`** 时，普通重开保留显式覆盖，哪怕它与当时的全局值相同。未覆盖的停机时间和插件跟随最新全局配置。Chrome 参数、代理、入口网址、窗口模式、登录检查和命令设置沿用上次启动的快照，包括留空的项。旧会话第一次重开遇到新增的快照字段时，取当前全局值或内置默认值，保存后供后续重开使用。
- **插件按 ID 继承。** 省略 `plugins` 继承全局列表，`"plugins": []` 关闭全部继承，包括以后新增的插件。`{"id":"headers","enabled":false}` 只禁用该插件。会话声明整项替换同 ID 的插件，`options` 不做深合并。启停插件或修改选项只固定该 ID。启停插件触发会话重启时，与普通重开一样，未覆盖的插件和停机时间会刷新。覆盖 `headers` 时请写全主机范围。

全局配置里的插件入口和登录脚本相对状态目录解析，会话输入里的相对路径从执行 boathook 的目录解析。命令行的 `--url`、`--headed` 和 `--headless` 优先于 `session.startUrl` 和 `browser.headed`。命令的兜底时限默认为 25 秒，`commands.timeout` 接受正整数加 `ms`、`s`、`m`、`h` 或 `d`。当次调用的 `--timeout` 仍使用毫秒数。

`artifacts.retention` 下的每一项独立继承。某类产物未配置保留期时，清理和 `config inspect` 都使用 `artifacts.retention.default`。上例只将截图保留期改成 1 天，录像、追踪和默认保留期仍使用全局设置。数组、`browser.proxy`、`login` 和 `environments` 各自整项替换。

启动成功后，boathook 把会话生效值写入 `boathook.db`，包括内置默认值和各类产物实际使用的保留期。daemon、`session status` 和 `config inspect` 共用这份快照。会话停止后，查询仍显示上次启动的值。全局专属设置从 `settings` 表读取。会话配置以 JSON 存在 `sessions.config` 中。`overrides.fields` 列出显式覆盖的字段，`overrides.plugins` 记录单独覆盖的插件 ID 或 `"all"`，具体值保存在对应配置项中。

`config inspect` 的 `settings` 沿用配置文件的字段路径。`policy` 取值为 `global`（仅全局）、`follow`（未覆盖时重开跟随）或 `snapshot`（普通重开保留快照）。例如，`settings.session.stopIfIdleFor.overridden` 表示会话是否固定了停机时间。敏感项只显示是否配置。加 `--plugin ID` 可查指定插件的选项。总览会核对会话设置与运行中插件列表的版本。如果重读一次后版本仍不一致，命令返回 `SESSION_BUSY`，请重试。

### Service Worker

在全局或会话配置中将 `browser.serviceWorkers` 设为 `"block"`，可阻止页面注册新的 Service Worker。默认值 `"allow"` 允许注册。会话启动或重启时，boathook 在创建浏览器上下文时应用该配置。

```bash
printf '%s\n' '{"browser":{"serviceWorkers":"block"}}' |
  boathook session start qa-sw --config -
```

复用 profile 时，其中已注册的 Service Worker 仍可能接管请求。

### Chrome 启动参数

启动会话或 Trace 查看器时，如果临时目录路径过长，容不下 Chrome 的 `SingletonSocket` 路径，boathook 只为 Chrome 子进程设置 `TMPDIR=/tmp`（Linux）或 `MAC_CHROMIUM_TMPDIR=/tmp`（macOS）。终端环境和已保存的用户资料保持不变。

[全局配置](#自动停机和删除)中的 `browser.args` 指定新会话的默认启动参数。
要保留 Chrome 的本地网络访问检查，只需把 `browser.args` 设为 `[]`。也可以只为一个新会话取消默认参数。

```bash
cat > plain.json <<'JSON'
{"browser":{"args":[]}}
JSON
boathook session start plain --config ./plain.json
```

<details>
<summary>覆盖启动参数或刷新已保存的配置</summary>

会话传入的数组会整体替换本机数组。省略该字段时沿用本机默认值。会话中的所有浏览器都使用保存的设置。要重新读取本机默认值，运行 `boathook session restart NAME --config path.json`，提交包含插件在内的完整配置并省略 `browser.args`。

```bash
boathook config validate ./plain.json
boathook config validate - < ./plain.json
printf '%s\n' '{"browser":{"args":["--lang=en-US"]}}' |
  boathook session start custom --config -
```

每项只填一个可信的 `--flag` 或 `--flag=value`。boathook 按顺序交给 Patchright，由 Chrome 处理重复开关。`--disable-features` 等开关可能覆盖上游默认值。参数会出现在进程和会话文件中，请勿传入凭据。用户资料、调试连接、实例标识、无头模式、用户代理和代理服务器由 boathook 管理。

</details>

## 升级已安装的版本

在 macOS（Apple Silicon 或 Intel）和 Linux x86-64 上先运行 `boathook upgrade --check`，再运行 `boathook upgrade`。CLI 自动选择对应平台的发行包，沿用原状态目录。版本检查不会校验已有数据的兼容性。

确认升级后，安装器停止所有确认正在运行的会话，跳过状态为 `unknown` 的会话并原地保留其文件。主目录由系统软链接指向数据盘时，也可以直接使用默认的 `~/.boathook/`，无需额外的启动脚本。

**已有 SQLite 数据库时升级**

继续用标准发行包运行 `boathook upgrade`。`boathook.db` 的结构版本独立于 CLI 版本。结构版本相同时跳过迁移和备份。跨多个版本升级时，安装器先在私有副本上依次演练所有缺少的步骤，再请你确认停机。只想预检时，在解压的发行包里运行 `bash install.sh --dry-run`。

如果安装器提示有会话启动未完成，请先用旧版核对该会话。仍在启动时等它完成，曾意外中断时用旧版正常启动并停止该会话，再重试升级。如果会话资料或已保存的模板缺失，请先恢复资料。上述预检未通过时，正在运行的会话会保持原状。

停机后，安装器核对最终状态并保存私有快照，用一个 SQLite 事务完成所有缺少的升级步骤。表结构、完整性和外键检查通过后才切换命令入口。事务提交且新版数据库回读成功后，才替换 `backups/previous.db`。跨多个版本也只保存升级起点的数据库。需要长期保留更早的快照时，请在升级前另存一份。

`backups/` 目录权限为 `0700`，备份文件权限为 `0600`。数据库可能含有未加密的敏感设置，请妥善保管。浏览器资料和插件文件留在原处。用 `boathook session start NAME` 重开已停止的会话。

已启用闲置删除且有会话时，安装器在切换后确认新版回收进程已启动。补启一次仍未能确认时，已完成的升级会保留。请检查 `cache/retention.log`，启动会话时会再次尝试回收。

安装器拒绝未知结构和数据库降级。提交前迁移失败会回滚数据库。升级中断时，请保留两版程序、`backups/` 下的所有文件（包括可能存在的 `.pending-v<N>.db`）和命令旁的 `.boathook-<version>.previous` 链接，重新运行同一发行包的安装器。安装器会先验证再复用临时快照。若事务已经提交，只完成备份，无需再次停止会话。数据库和文件系统无法保证断电时同时提交。

**首次从 9.5.0、9.6.0 或 9.7.0 升级到 SQLite**

- Linux x86-64 直接运行 `boathook upgrade`。旧版 Mac 命令会返回 `UPGRADE_UNSUPPORTED_PLATFORM`，请重跑一次[快速上手](#快速上手)中的安装命令。之后两端都用 `boathook upgrade`。
- 保留原来的命令入口和状态目录，使用同一台机器和系统账号。使用不带预装插件的标准发行包。转换程序随发行包校验，只在安装时加载，无需另装 Bun 或执行迁移命令。
- 先保存网页里未提交的内容，完成或取消模板登录，暂停其他调用。安装器显示会话、已保存标签、模板和插件数量。确认后，旧版保存并停止运行中的会话。安装器在原目录内准备数据库和备份，回读核对后再替换旧记录、切换命令入口。取消确认会保留运行中的会话。
- `~/.boathook/` 继续使用原路径。全局 JSONC 原文、会话配置与覆盖项、标签 ID、名称、顺序、网址和当前页均保留。会话的 Chrome 资料和 `plugins/` 中的所有包留在原处，已保存模板的资料按版本整理。用 `boathook session start NAME` 重开会话，核对 `boathook --session NAME tab list`、`boathook template list`、`boathook plugin list` 和 `boathook --session NAME plugin list`。
- 旧版 `session reseed` 后尚未重开的会话可能没有标签记录。安装器会列出这类模板会话，重开时会打开配置的入口页或 `about:blank`。主动关闭全部标签后保存的空列表仍为空。

**首次导入 JSON 的备份与恢复**

请为配置、会话、登录资料、模板和插件的备份预留空间。安装器将原始数据和旧命令链接归档到 `~/.boathook/backups/legacy.tar`。归档含有未加密的登录资料，后续数据库升级和闲置清理都会保留它。核对迁移结果后请妥善保管或安全删除。

首次导入会跳过状态不明的会话和缺少会话记录的残留目录。原文件留在原处，并随其他资料存入 `backups/legacy.tar`。已有同名备份或格式混杂时，安装器会停止。普通切换失败会尝试还原旧入口和数据，已停会话需手动重开。多文件切换不保证断电原子性。若提示 `.json-upgrade` 残留，请暂停调用并保留该目录、备份及旧版 `releases/`，先核对命令入口与数据是否匹配。

<details>
<summary>本地发行包、兼容性预检和无人值守升级</summary>

- 在解压后的发行包中运行 `bash install.sh --dry-run`，可提前检查发行包、已保存的标签和插件入口。用 `bash install.sh` 安装。重装同一版本会复用已有文件。
- 使用 `boathook --json upgrade --check` 查询已安装和可用版本。用 `--repo OWNER/REPO` 指定发行仓库，或用 `--archive PATH` 指定与当前平台匹配的本地发行包。
- 确认可备份、迁移并停止所有运行中的会话时，才给安装器或 `boathook upgrade` 传入 `--yes`。

</details>

## 参与开发

使用 [`.bun-version`](.bun-version) 指定的 Bun 版本。构建使用 Bun 实验性的原生 AOT 编译器，支持从磁盘加载脚本和插件。从源码安装时运行 `bash setup.sh`。若要复用已安装的 Chrome，先设置 `BOATHOOK_CHROME_EXECUTABLE`。

<details>
<summary>编译、测试与会话模型检查</summary>

### 验证源码构建

```bash
bun install --frozen-lockfile
bun run check
bun test
bun run build
./dist/boathook --json doctor
bun run test:integration
bun run test:network
```

`bun run test:integration` 在独立进程中运行所有测试组，最多同时运行两组。传入组名时只运行指定的组，并发上限相同，例如 `bun run test:integration lifecycle config`。可按[测试组清单](scripts/smoke/suites.ts)和 [CI 矩阵](.github/workflows/ci.yml)复现单个分片。

最后两条命令会使用 Chrome、独立的用户资料和本地测试服务。网络测试还需要 OpenSSL。

安装 Java 和 TLC 后，可运行[有界模型检查](test/model/SessionControl.tla)，验证选页、命令顺序和清理行为。上游会替换 v1.8.0 的下载文件。要复现 [CI 构建](.github/workflows/ci.yml)，请用 Apache Ant 构建工作流中固定的 TLA+ Tools 源码版本。`parallel` 场景展示两个标签页并行调用浏览器的轨迹。`observe` 检查跨页观察只使用空闲标签页，`unsafe-read` 展示移除这一条件后的并发冲突。

```bash
export BOATHOOK_TLC_JAR=/absolute/path/to/tla2tools.jar
sh test/model/check.sh
sh test/model/check.sh config
sh test/model/check.sh invocation
sh test/model/check.sh late-effect
sh test/model/check.sh other-tab
sh test/model/check.sh parallel
sh test/model/check.sh action
sh test/model/check.sh drop
```

`config` 检查[并发读取](test/model/ConfigRead.tla)与[重启规则](test/model/ConfigRestart.tla)。混用版本、遗漏继承、合并旧覆盖项和丢失快照这四种错误都必须触发对应的反例。

[命令交接模型](test/model/Invocation.tla)跟踪前后两条命令在同一标签页上的执行权，检查启动中取消、脚本消息排队、回调迟到、插件取消通知和弹窗归属。模型只要求宿主继续处理本地工作，允许浏览器和回调永远不返回。运行 `late-effect` 可看到下一条命令开始后，旧操作才在页面生效。旧命令不能再派发动作，也不能释放新命令的执行权。

`holds-stall` 和 `action-stall` 检查取消本地等待期限后，驱动一直不回应输入的情况。[按压模型](test/model/InputHolds.tla)在驱动无法确认清理成功时阻止复用该页。`reuse-fenced` 检查错误放行，`other-tab` 展示另一页仍能工作。Linux CI 运行全套模型并核对预期反例。检查结论限于各模型定义的场景和假设。

[超时收尾模型](test/model/BoundedDrain.tla)允许普通浏览器或插件调用一直不返回。`drain` 检查命令能否停止本地等待、释放执行权并保留标签页和会话。`tab-close` 和 `session-close` 分别模拟自动关页和停会话，两者都会违反 `PreserveBrowser`。`unbounded` 模拟无限等待，违反 `Resolved`。模型将期限抽象成事件，实际时长由编译版测试验证。

运行 `sh test/model/check.sh hold-barrier`，检查持有按键时，独占请求会不会挡住解除冲突所需的松键。`hold-barrier-late` 等到整个会话空闲才检查按压，`hold-barrier-early` 在前序松键仍能完成时提前拒绝独占请求，两种错误策略都应产生反例。

运行 `sh test/model/check.sh barrier`，在受阻页和另一页的读取之间插入一条会话命令。两页必须保持打开，另一页的读取必须真正开始。`barrier-call`、`barrier-cleanup` 和 `barrier-session` 分别去掉页面调用、清理和会话等待页面准备的本地时限，均应产生违反 `PeerRuns` 的反例。

[插件配置事务模型](test/model/ConfigTransaction.tla)允许插件或存储一直不回执。运行 `sh test/model/check.sh transaction`，检查取消后等待方能否收到结果，以及浏览器命令能否只在配置已确认时开始执行。`transaction-queue`、`transaction-late` 和 `transaction-release` 分别模拟遗漏排队请求、遗漏新请求和过早放行。

用[页面动作模型](test/model/PageAction.tla)检查准入、弹窗回复、持有输入、焦点恢复与观察收尾。`drop` 故意将拖拽取消改成松手，TLC 应给出误提交的反例。`unsafe-resume` 模拟恢复调度时错误放行未清理的输入。`returned` 模拟遗漏以回执返回的输入失败。

[视口模型](test/model/ViewportDrain.tla)检查视口设置受阻时其他标签页能否继续工作，以及渲染进程不回复时原命令能否释放执行权。运行 `sh test/model/check.sh viewport-legacy` 可查看旧策略的阻塞轨迹。`viewport-exclusive`、`viewport-write`、`viewport-rollback` 分别验证全局独占、写入失联和回滚失联的影响。[浏览器冒烟测试](scripts/smoke/sessions.ts)在渲染进程受阻时实际执行视口命令。

</details>

### 架构

[调度器](packages/core/src/daemon/scheduler.ts)管理资源预留，等待收尾后放行。[命令监督器](packages/core/src/daemon/supervisor.ts)报告进度和最早期限。[操作](packages/core/src/runtime/operation.ts)管理子任务与取消。资源持有者按每次实际使用登记中断回调，使用结束就撤销。[流读取测试](test/operation.test.ts)用浏览器以外的资源验证了这套规则。

[软件地图](docs/model.c4)及其[视图](docs/views.c4)展示一条命令如何从 CLI 到达标签页，以及会话存储和插件生命周期。调整组件边界、状态归属或依赖关系前，先更新模型并预览。

打开「动作确认与事件分发」视图（`actionEvents`），可以看到主操作确认后如何生成回执、输出诊断日志和记录步骤。[守护进程](packages/core/src/daemon/execute.ts)在启动时组装接收端。新增的 `actionSinks` 只收到命令名、跟踪 ID 和时间信息。[录制模块](packages/core/src/commands/video.ts)在目标确定后将步骤文案绑定到本次录制。

```bash
bun x --bun likec4@1.61.1 validate --max-warnings 0 .
bun x --bun likec4@1.61.1 start .
```

### 自动发版

每个 PR 都跑四个平台的单元测试、模糊测试、会话和网络冒烟测试，以及 Linux 模型检查和两套基准测试。合入 `main` 后，[CI](.github/workflows/ci.yml) 分别判断能否复用四平台检查和基准测试。仅限同仓 PR，要求合入前 24 小时内发起的最新检查已通过，应执行的步骤完整，实际检出的文件树和父提交顺序与合入提交一致。证据不足、Squash 合并或改动 `.github/`、`.bun-version`、`bun.lock` 时重新检查。工作流摘要附有匹配的运行链接。

每次发版都重新构建、安装并冒烟验证三个平台的正式包。发布后，独立的只读任务核对标签，下载公开归档、校验文件和两个 npm 包并验证摘要。若注册表同步延迟，可以单独重试核验任务。

`main` 通过 CI 后，[发版流程](.github/workflows/release.yml)按上次发布以来的最高级别统一升级 CLI 和两个 npm 包。按 Conventional Commits 约定，`fix` 升 patch，`feat` 升 minor，`!` 或 `BREAKING CHANGE:` 尾注升 major，`0.x` 同样适用。仅有维护提交时跳过发布，标记了破坏性变更的除外。Squash 合并时保留类型和破坏性标记。

## 许可证

boathook 采用 [MIT 许可证](LICENSE)。
随包提供的 FFmpeg 是独立程序，按 GPL-2.0-or-later 分发。发行包的 `licenses/ffmpeg/` 包含许可证及对应源码和构建脚本的下载地址；源码包作为独立文件放在同一个 [GitHub Release](https://github.com/Mobiwuhu/boathook/releases) 中。
