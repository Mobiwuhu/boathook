<h1 align="center">
  <img src="assets/readme/boathook.svg" width="100%" alt="boathook 在同一个 Chrome 会话 qa 中按名称操作 home 和 docs 两个标签页">
</h1>

<div align="center">

[English](README.md) · [安装](#快速上手) · [标签页](#命名与选择标签页) · [Flow](#运行-flow) · [插件](#会话配置与插件)

</div>

**boathook** 是面向开发者和 AI Agent 的 Chrome 自动化命令行工具。在一个终端启动会话，换个终端就能按名称操作其中的标签页。命令行和 Playwright 脚本共用同一个浏览器，每个会话都有独立的用户资料。

## 快速上手

在 Linux x86-64 或 macOS（Apple Silicon 或 Intel）上安装[最新稳定版](https://github.com/Mobiwuhu/boathook/releases/latest)。安装器会下载 Chrome for Testing 和 FFmpeg，CLI 已内置 Bun。

```bash
bash -o pipefail -c '
  curl -fsSL https://raw.githubusercontent.com/Mobiwuhu/boathook/main/install.sh |
    bash -s -- --latest
'
```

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

请使用实际快照返回的引用。以上面的结果为例，运行 `boathook --session qa assert visible @e1` 可以检查链接是否可见。元素换序或仅改变网址锚点后，引用仍指向原节点。刷新、节点被替换或切帧后，需要重新获取快照。每次成功获取快照都会替换该标签页的旧引用。

默认显示无障碍树。`-i` 或 `--interactive` 保留控件、标题、状态和对话框。`--selector CSS` 将范围限定为当前帧内唯一匹配的元素。`--depth N` 限制显示深度，根节点从 0 算起。`--compact` 隐去无名分组并保留其中的内容。`--urls` 显示解析后的 HTTP(S) 链接目标，省去凭据、查询参数和锚点。可见模态框打开时，默认范围跟随模态框。显式选择背景范围时，只能查看内容，结果不含引用。

### 比较快照和网址

```bash
boathook --json --session qa snapshot --full --selector main > before.json
boathook --json --session qa snapshot --delta --selector main
boathook --session qa diff snapshot
boathook --session qa diff snapshot --baseline before.json
boathook --session qa diff url https://baseline.example.com/page https://current.example.com/page --screenshot
```

每次成功获取快照都会更新该视图的基线。首次抓取或替换文档后，`--delta` 返回完整树。后续比较返回新增、移除和变化节点。JSON 路径从 0 开始，逐层对应 `nodes` 和 `children` 的下标。`refs` 按路径给出当前可用的引用。`--full` 返回完整结果并重建基线。抓取失败时保留仍有效的基线。每个标签页在内存中最多保留六个近期视图，并限制单个视图的大小。

`diff snapshot` 使用所选帧和文档的最近视图，显式指定的选项须与基线一致。比较不同文档时，传入保存的完整 JSON 快照。`diff url` 在临时页抓取结构，当前标签页和它的基线保持独立。加 `--screenshot` 可同时比较截图，加 `--full` 可截取整页。`--flow FLOW` 取 Flow 的 `goto` 路径，在两套部署上逐项比较。`--threshold` 指定单个颜色通道的容差，取值 0 到 1，默认 0.1。结构变化独立报告。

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

**`--tab` 只为这条命令选页。** 读完 `home` 的标题后，当前页仍是 `docs`。省略 `--tab` 就会读到它的标题。要让后续命令都默认操作 `home`，运行 `boathook --session qa --tab home tab switch`。

脚本需要在多次调用中固定同一页时，只读取一次标签页 ID。改名保留该 ID。原页关闭后，即使有新页沿用旧名，使用原 ID 也会返回 `TAB_GONE`。省略 `--tab` 就恢复使用当前页。`tab switch` 的 JSON 回执包含 `tabId`、`name` 和 `activeTabId`。CLI 当前页和 Chrome 实际前台相互独立。

```bash
TAB_ID=$(boathook --json --session qa tab list | bun -e 'const { data } = await Bun.stdin.json(); const tab = data?.find(({ name }) => name === "docs"); if (!tab) process.exit(1); console.log(tab.tabId)')
boathook --session qa --tab "$TAB_ID" title
boathook --session qa --tab "$TAB_ID" snapshot
boathook --session qa title
```

同一会话中的标签页共用登录态和插件。不同标签页上的命令可以并行，同页的下一条命令会等上一条收尾。脚本、Flow、标签页管理和共享配置变更会独占会话。

### 控制后台标签页和窗口

默认由 Chrome 调度后台页。内置输入操作执行期间，boathook 临时为目标页模拟焦点，让键盘事件和动画帧正常运行。即使操作失败也会恢复原生调度。请先恢复冻结的标签页再发送输入。

后台页需要持续执行定时器和动画帧时，使用 `tab keep live`。页面脚本会看到模拟的焦点和可见状态，持续工作会增加 CPU 开销，Chrome 前台仍停留在原来的标签页。用 `tab keep frozen` 暂停隐藏的标签页，用 `tab keep throttled` 恢复 Chrome 原生后台调度。在 Chrome 界面选中冻结页时，Chrome 也可以恢复该页。`tab switch` 只修改 CLI 选页。关页或重启会话后，后台策略失效。

`window new` 打开独立的 Chrome 窗口，并把窗口的首个标签设为 CLI 当前页。`window list` 显示 Chrome 窗口 ID 和其中的受管标签页。`window close ID` 关闭本次会话运行中由 `window new` 创建的窗口内的受管标签页。`inspect` 在有界面会话中为指定标签打开 Chrome DevTools。用 `session start NAME --headed` 启动有界面会话。

```bash
boathook --session qa --tab home tab keep live
boathook --session qa --tab home tab keep frozen
boathook --session qa --tab home tab keep throttled
boathook --session qa window new https://example.com --name preview
boathook --session qa window list
boathook --session qa --tab preview inspect
```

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

按压默认在 10 秒后到期。首次按下时可用 `--hold-for MS` 指定时长，最长 30 秒。用 `--input-hold ID input cancel` 释放两类按键。导航、关页、停止会话和命令超时同样会清理按压。Chrome 无法清理按压时，boathook 会尝试关掉该页。Flow 的步骤共用本次运行的按压，成功和失败都会释放剩余按键。

### 导航、读正文和执行表达式

启动具名会话用 `session start NAME --url URL`，已有标签页内用 `goto URL`。`goto` 返回最终地址、标题、实际 HTTP 状态和重定向链。HTTP 错误页加载成功时会返回状态和页面结果。请求失败时会返回导航错误。同文档导航等没有 HTTP 响应的情况在 JSON 中用空状态值表示。

`read` 提取所选文档的已渲染正文，优先选取主区域或文章，并跳过导航、边栏和隐藏内容。`--outline` 按 HTML 层级显示标题。`--filter` 按字面内容忽略大小写过滤段落，并保留匹配段落所在的标题。输出上限为 50,000 个 UTF-16 码元。JSON 包含文档地址、标题、正文、上限和截断状态。

`eval` 从位置参数、标准输入或 Base64 中选择一种表达式来源。终端用 `--stdin` 输入多行 JavaScript，或用 `--base64` 传入 Base64 编码的 UTF-8 表达式。解码后的源码最多 128 KiB。Flow 使用 `input.expression` 或 `input.base64`。

```bash
boathook --json --session qa goto https://example.com/guide
boathook --session qa read
boathook --session qa read --outline --filter install
boathook --session qa eval --stdin <<'JS'
const headings = [...document.querySelectorAll('h1, h2')];
headings.map(heading => heading.textContent);
JS
boathook --session qa eval --base64 ZG9jdW1lbnQudGl0bGU=
```

### 读取 HTTP 文档和跳转站内路由

`read URL` 直接发出 HTTP(S) GET。请求独立于浏览器会话，也不使用 Cookie、认证头或环境代理。响应需为 UTF-8 文本且不超过 1 MiB。默认超时为 10 秒，使用 `--timeout` 最多可设为 60 秒。`--raw` 在普通标准输出中逐字节保留正文。`--require-md` 要求响应类型为 `text/markdown`，并可尝试一次 `.md` 地址。`--llms index` 和 `--llms full` 分别沿路径向上查找 `llms.txt` 和 `llms-full.txt`，最多到原始域的根目录，返回文件正文。

`pushstate` 在标签页主文档中添加同源历史条目并派发 `popstate`。监听该事件的应用可在不刷新页面的情况下渲染目标内容。异步渲染时用 `wait` 确认内容出现。可通过 `back` 和 `forward` 遍历历史条目。

```bash
boathook read https://example.com/guide --raw
boathook read https://example.com/guide --require-md
boathook read https://example.com/guide --llms index
boathook --json --content-boundaries read https://example.com/guide --raw
boathook read https://example.com/guide --llms full
boathook --json --session qa pushstate /guide/install
```

### 查看请求和页面异常

`network requests` 显示所选标签页最近 500 条请求，包含进行中和失败的请求。各过滤条件可组合，状态支持单个状态码、区间或类别。用列表返回的 ID 执行 `network request` 查看详情。查询参数值和敏感请求头会被隐藏。加 `--content text` 或 `--content all` 可读取 Chrome 仍保留且符合限额的响应正文。`network requests --clear` 清空请求历史。`errors` 可重复查看未捕获的页面异常，`errors --clear` 返回并清空异常历史。动作观察窗口独立记录。

```bash
boathook --json --session qa network requests --filter /api --type xhr,fetch --method GET --status 4xx
boathook --session qa network request REQUEST_ID
boathook --session qa network har start --content text
boathook --session qa reload
boathook --session qa network har stop ./qa.har
boathook --session qa intercept add '**/analytics/**' --abort --resource-type fetch
boathook --session qa intercept add '**/api/demo' --body '{}' --allow-origin https://app.example.com
boathook --session qa errors --clear
```

HAR 采集所选标签页在开始录制后发起的请求。默认 `none` 不含正文，`text` 收录符合条件的文本响应正文，`all` 还收录 Base64 编码的二进制响应正文。正文只收录长度已知、未经压缩且不超过 64 KiB 的响应。每次采集最多保存 500 条请求和 2 MiB 原始响应正文。导出失败时，可以再次执行 `network har stop PATH` 导出同一份记录。执行 `network har cancel` 或关闭标签页会丢弃采集。

`intercept add` 按 URL 模式匹配请求，也可限定逗号分隔的资源类型。`--abort` 中断匹配的请求。模拟响应可用 `--allow-origin` 允许一个精确的 HTTP(S) 来源读取。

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

### 设置视口或设备

`viewport set` 同时更改当前标签页和后续新标签页的默认设置，其他已打开的标签页保持原样。`tab new` 在导航前应用默认设置。网页自行打开的弹窗可能先发出请求、运行脚本，随后才登记到会话。需要验证首屏行为时请用 `tab new`。重启会话会恢复启动时的默认设置。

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

用 `--annotate` 从新生成的交互元素快照绘制编号。JSON 回执把每个编号映射到元素引用，并返回对应的 `snapshotId`。元素裁剪沿用已选帧。截图范围与标注坐标使用 CSS 像素，图片像素尺寸随设备像素比变化。

```bash
boathook --json --session qa screenshot take --annotate --out controls.png
boathook --json --session qa screenshot take --if-changed --threshold 0.01
boathook --session qa screenshot take --screenshot-format jpeg --screenshot-quality 85
boathook --json --session qa diff screenshot --baseline controls.png --output diff.png
```

`screenshot take` 的 `--threshold` 表示允许跳过写入的最大变化像素占比，范围是 0 到 1。基准是同一文档、同一范围上次成功保存的可比截图。`diff screenshot` 的 `--threshold` 表示归一化后的逐通道颜色容差，默认 0.1。回执返回变化像素百分比和尺寸差异。制作基准图时请使用相同的视口或元素范围。

输出路径的 PNG 或 JPEG 后缀决定编码，JPEG 质量接受 0 到 100 的整数。无界面 Chrome 默认隐藏滚动条。在 `session start` 传 `--hide-scrollbars true` 或 `false` 可设置滚动条策略。已有会话通过 `session restart` 传入该参数切换。

### 读取和高亮元素

在选中的帧中，使用唯一匹配的 CSS 选择器或当前快照引用。匹配多个元素时请缩小范围，或使用 `element-count` 计数、`extract select` 批量提取。两条命令均可搜索开放的 Shadow DOM。

```bash
boathook --json --session qa get value '#email'
boathook --session qa get attr '#email' value
boathook --session qa get styles '#submit' color
boathook --session qa get box '#submit'
boathook --session qa is enabled '#submit'
boathook --session qa highlight '#submit'
```

`get text` 读取渲染文字。`get html` 返回内部 HTML，`html` 还包含元素本身。原始 HTML 可能包含隐私数据。`get value` 读取控件当前值。`get attr` 读取指定属性，JSON 区分空字符串和缺失属性（`null`）。`attr @e1` 列出全部属性。读取控件值和 `value` 属性时会遮蔽密码、隐藏和文件输入框，以及标记为验证码或支付信息的字段。此时 `get` 的 JSON 返回 `value: null` 和 `redacted: true`。

`get box` 返回相对主视口的 CSS 像素坐标，已计入子帧偏移，另附帧序号和设备像素比。`get styles` 省略属性名时返回全部计算样式。`is visible`、`is enabled` 和 `is checked` 返回布尔值。隐藏元素的可见性为 `false`，找不到元素则报错。`highlight` 显示两秒轮廓，期间仍可点击。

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

DOM 操作、元素等待和 Flow 条件使用选中的文档。帧被移除后，需要重新选帧或运行 `frame main` 回到主文档。切换后请重新获取快照。导航、整页截图、`run`、`page-eval` 和插件仍使用整个标签页。

### 等待页面条件

每次选择一种等待方式。选择器状态可用 visible、hidden、attached 或 detached，默认为 visible。元素不存在时，hidden 和 detached 均满足。文本按区分大小写的可见正文子串匹配。URL 默认按字面子串匹配，含星号时按整条 URL 的 glob 匹配，星号可跨任意字符。用 `--url-match substring` 匹配字面星号，用 `--url-match regex` 匹配 JavaScript 正则源。加载状态等待针对选中文档的当前状态。`--fn` 在选中文档的主世界求值同步表达式。对于会进入网络空闲的页面，可用 `networkidle`。在 `wait` 前设置全局 `--timeout` 可调整执行预算。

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

`--exact` 能区分 “Save” 和 “Save draft”。多个元素同时命中时会拒绝写入。请改用唯一选择器，或用从 0 开始的 `--index N` 指定目标。元素换序和同文档历史变化后，引用仍指向原节点。刷新页面或替换节点后需要重新获取快照。

用 `""` 清空输入框。输入以短横线开头的字面值时，在值前加 `--`。填写回执只报告长度，不回显输入值。JSON 中的 `data.warning` 会区分长度截断 `value_truncated`、页面改写 `value_changed` 和无法回读 `value_unverified`。下拉框默认匹配值或完整标签。标签重名且对应不同值时，用 `--by value` 指定唯一值。只按标签匹配可用 `--by label`。

### 点击、拖拽和滚轮

```bash
boathook --session qa dblclick '#row'
boathook --session qa click '#menu' --button right --modifiers Shift
boathook --session qa click '#details' --new-tab
boathook --session qa gesture drag '#card' --to '#lane' --human
boathook --session qa hover '#save' --duration 250
boathook --session qa tap '#save'
boathook --session qa mouse move 160 240 --steps 8 --duration 120
boathook --session qa mouse wheel -80 20
```

用 `hover --duration` 控制悬停时长。`tap` 发送真实触摸事件，失败时不会改用鼠标点击。`gesture drag SOURCE --to TARGET` 两端都能用 CSS 或快照引用。

点击和拖拽在当前选中的帧中查找元素。鼠标坐标以标签页顶层视口为基准，单位为 CSS 像素。滚轮在鼠标当前位置派发，参数依次为纵向和横向像素，默认值为 100 和 0。

点击和双击的 `--button` 支持 `left`、`middle`、`right`、`back` 和 `forward`。用 `+` 或逗号组合 `Alt`、`Control`、`Meta` 和 `Shift`，点击结束后临时按下的修饰键会释放。`--human` 或 `--input-mode smooth` 为本次操作设置移动路径。用 `--steps`（1–240 步）和 `--duration`（毫秒）调整移动。拖拽失败时会释放按下的鼠标键。

`click --new-tab` 在链接所在文档中解析 HTTP(S) 地址，直接打开受管标签页，跳过点击事件。JSON 回执包含新标签页 ID。在 `click` 前加全局参数 `--tab NAME` 可保留当前选中的标签页。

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

Flow 步骤沿用相同入口，例如 `{"command":"type","input":{"selector":"#name","text":"abc","delay":30}}` 和 `{"command":"keyboard inserttext","input":{"text":"中文"}}`。

### 按页面语义定位元素

`find` 使用当前选中的文档。默认动作是 `click`，也可指定 `fill VALUE`、`check`、`hover` 或 `text`。语义定位要求唯一命中。

```bash
boathook --session qa find role heading text --name 'Order summary' --exact
boathook --session qa find text 'Sign In' click --exact
boathook --session qa find label Email fill 'user@example.org' --exact
boathook --session qa find placeholder 'Search…' fill 'query'
boathook --session qa find alt 'Company logo' click
boathook --session qa find title 'More information' hover
boathook --session qa find testid submit-button click
boathook --session qa find first '.result' text
boathook --session qa find nth 1 '.result' hover
boathook --session qa find last '.result' click
```

角色名不区分大小写。通过 `--name` 指定的无障碍名称默认按子串匹配，不区分大小写。可见正文 `text` 和关联标签 `label` 默认按区分大小写的子串匹配。加 `--exact` 可匹配完全相同的名称、正文或标签。占位提示、替代文本、元素标题和测试标识默认完整匹配并区分大小写。`find title` 使用元素的 `title` 属性。

`first`、`nth` 和 `last` 在选中文档的 CSS 匹配结果中选取元素。`nth` 从 0 开始，负数从末尾倒数。这三个入口也接受当前快照中的引用。启用 JSON 输出时，`text` 动作返回 `data.text`。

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

用 `scrollintoview` 将目标通过所在的滚动区域移入视口，支持 CSS 选择器及 `snapshot` 中的元素引用。下一条命令读取的位置已经更新。在 Flow 中可以使用 `{"command":"scroll","input":{"target":"right","distanceOrY":90,"selector":"#pane"}}` 和 `{"command":"scrollintoview","input":{"target":"#footer"}}`。

### 观察页面操作的结果

```bash
boathook --json --session qa --observe click '#save'
boathook --session qa --tab "$TAB_ID" snapshot
```

在导航、点击、表单编辑、上传、按键、滚动或手势命令前加 `--observe`。读取命令保留原输出。Flow 默认继承这个选项，可在单个步骤中设置 `"observe": true` 或 `false`。

先看 `data.action.status`。动作完成后，`data.result` 保留原结果。`data.observation.tabId` 指明实际读取的标签页，点击后跟随新页时读取新页。快照包含最新引用、`snapshotId` 和按页递增的 `revision`。即使内容标为 `unchanged`，也要用本次返回的新引用。网络摘要最多等待 1.5 秒，列出未结束的请求、失败请求和页面异常。控制台和网络历史仍可单独查询。

如果动作已完成，观察状态为 `busy`、`failed` 或 `timeout`，只需在观察页重新运行 `snapshot`。重复操作可能导致二次提交。遇到弹窗时先答复，即可取得原动作的结果。

### 恢复会话

关掉终端后，Chrome 仍在运行。会话默认空闲 24 小时后关闭，也可以手动执行 `session stop`。两种方式都会保存用户资料和标签页地址。用同一个名字启动时，boathook 会重新打开这些网址，恢复标签页名称、ID 和当前选择。停止前请先保存页面中尚未提交的内容。

```bash
boathook session stop qa
boathook session start qa
boathook --session qa tab list
```

<details>
<summary>命名规则、弹出页和对话框</summary>

- 会话名和模板名限 1 至 64 个 ASCII 字符。首位用英文字母或数字，后续还可以用点、短横线和下划线。标签页名称沿用这些规则，区分大小写，在会话内唯一。序号仅用于展示，`t-` 前缀留给自动生成的 ID。
- `tab list` 列出从 1 开始的序号、ID、名称、标题、网址和当前页标记。收到命令时，boathook 把 `--tab NAME` 解析为 ID。改名保留 ID，排队期间目标页关闭则返回 `TAB_GONE`。省略 `--tab` 时，轮到命令执行才确定当前页。
- 网页弹出的新窗口会登记为未命名标签页。`tab list` 显示来源页。用 `click` 或 `find role` 操作当前页时，只有 Chrome 确认了一次用户手势、唯一新页准备完成且期间未重新选页，才跟随新页。显式 `--tab`、多个候选、延迟或归属不明确的弹窗均保留原选择。切换后请在新页重新获取快照。
- 点击开窗时，JSON 回执的 `action.tabId` 标明来源页，`openedTabIds` 列出已登记的新页，`activeTabId` 标明最终的 CLI 当前页。晚到的新页可用 `tab list` 查看。CLI 选页和浏览器窗口焦点相互独立。
- `tab close` 默认关闭当前页，也可以用 `--tab 名称` 或 `--tab ID` 选页。关闭当前页后会选中下一页，关闭末页则选中前一页。空会话保持为空，直到新建标签页或在启动时指定网址。
- 原生弹窗默认手动处理。用 `boathook --session qa --tab "$TAB_ID" dialog auto-accept`、`dialog auto-dismiss` 或 `dialog auto-off` 设置该页后续弹窗的策略。自动接受和拒绝都会让 alert 继续。接受 confirm 返回 `true`，接受 prompt 提交默认值，接受 beforeunload 允许离开页面。拒绝 confirm 返回 `false`，拒绝 prompt 返回 `null`，拒绝 beforeunload 取消导航。策略在标签页存活期间有效，重建标签页后恢复默认。用 `dialog status` 查询当前策略。
- 内置页面操作遇到原生弹窗时，JSON 先返回 `waitingForDialog`、`actionId`、`tabId` 和 `dialogId`。原动作继续占用该标签页，Flow 继续独占会话。在同一终端运行 `boathook --json --session qa --tab "$TAB_ID" dialog accept --dialog-id "$DIALOG_ID"`，也可以用 `dialog dismiss` 拒绝。输入框的答复文字放在 `accept` 后。省略标识时，只答复命令到达时该页正在等待的弹窗。
- 答复后会收到下一次等待或原动作的执行结果。等待期间和完成后 60 秒内，可用 `dialog status --action-id "$ACTION_ID"` 查询状态。完成后只保留状态。超时会关闭待处理的弹窗并等待清理。结果未知时请先检查页面，避免重复提交。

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
boathook --json session list --idle 7d
```

`LAST USED` 使用带毫秒的 ISO 8601 UTC 时间戳。启动浏览器、执行操作和操作结束都会更新时间。列出会话或标签页、查看状态和停机不会刷新它。多个标签页同时执行时取最近的时间，系统时钟回拨也不会让记录倒退。 参数校验失败、排队时取消、用 `plugin headers list` 检查配置都不会续期。Flow 按最外层任务计时，直到实际收尾。

`--idle`、`--older-than` 和 `monitor history --last` 均接受整数分钟（`30m`）、小时（`24h`）或天（`7d`）。一天固定按 24 小时计算，跨夏令时切换也一样。

`--idle 7d` 列出至少 168 小时未使用的会话。加上 `--running` 可限定运行中的会话。正在执行命令、状态不确定或没有使用记录的会话都会排除。未知时间在终端显示为 `-`，JSON 返回 `lastUsedAt: null`。查询只列出候选项。删除前请重新确认，已停止的会话可用 `boathook session remove NAME --yes` 删除。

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

新会话只在首次创建时复制模板。以后更新模板，已有会话仍使用各自的浏览器资料。请像保管凭据一样保管这些资料。

用 `boathook template login work` 继续未完成的草稿，也可以加 `--url` 补登其他站点后再保存。默认入口仍是首次指定的网址。用 `boathook template rename OLD NEW` 为已保存的模板改名。

## 运行 Flow

在启动 `qa` 的项目里，把以下步骤保存为 `flows/check.json`。这个流程会打开指定网址，检查一级标题是否可见，然后保存页面截图。

```json
{
  "variables": ["url"],
  "steps": [
    { "command": "goto", "input": { "url": "{{url}}" } },
    { "command": "assert", "input": { "type": "visible", "operands": ["h1"] } },
    { "command": "screenshot take" }
  ]
}
```

```bash
boathook --session qa flow run check \
  --var url=https://docs.github.com
```

在 CI 中加上 `--reporter junit > result.xml` 即可导出报告。步骤失败时仍会生成报告，并返回非零退出码。JUnit 在各步骤的 `<system-out>` 中记录附件路径。仓库的 [GitHub Action](.github/actions/boathook/action.yml) 接受 JSON 数组形式的命令参数。

用 `flow run ./check.json` 直接运行文件，用 `flow init smoke` 创建示例，或用 `flow list` 查找流程。步骤选项和报告格式见 `boathook help flow`。列表显示流程类型、来源和可执行状态。agent-browser 的捕获请求文件会标为暂不支持执行。

Flow 按顺序执行，默认在首个失败步骤停止。传入 `--continue-on-error` 可在普通失败后继续执行，退出码仍会反映失败。使用 `--json` 查看每一步的结果。使用 `--max-output` 限制输出后，可用回执中的 `output read` 命令取回完整报告，无需重复执行步骤。

### 标记页面内容并限制输出

在浏览器命令前加 `--content-boundaries`，可以按标签页、可获取的源和媒体类型标记页面内容。文本模式会逐行引用边界内的网页内容。JSON 回执在 `content` 给出来源，并把命令正文保留在 `data` 中。

```bash
boathook --session qa --content-boundaries --max-output 500 text
boathook --json --session qa --content-boundaries snapshot
```

`--max-output` 按 Unicode 字符限制回执正文，工具状态、附件位置和续读信息仍可获得。文本可按偏移量续读，快照、结构化结果和命令诊断需要完整读取。在同一会话使用回执提示的 `output read TOKEN` 即可读取已保存的结果，浏览器命令不会重跑。守护进程仅在内存中保留近期结果，最长 60 秒。JSON 回执的 `output.next` 提供续读令牌和偏移量。

### 复制、粘贴与上传文件

```bash
boathook --session qa clipboard write '示例文本'
boathook --json --session qa clipboard read --text
boathook --session qa --tab checkout clipboard copy
boathook --session qa --tab checkout clipboard paste
boathook --session qa --tab checkout upload '#files' first.txt 'second document.txt'
```

剪贴板默认保存在具名会话的内存中，同一会话的标签共享。停止或清理会话会清除这份文本。`clipboard read` 默认只返回文本元数据，加 `--text` 可读取内容。复制读取所选文档的实际选区。粘贴向该文档当前获得焦点的编辑区域派发纯文本粘贴事件。页面允许默认动作时由浏览器插入文本，页面取消事件时由它自己的处理器决定如何插入。

加 `--system --origin https://example.com` 可通过 Chrome 访问指定来源的系统剪贴板。所选文档来源必须一致，Chrome 必须已经授予对应权限。访问失败会返回错误。

上传接受选择器或当前快照引用。传入多个文件时，目标输入框需支持多选。CLI 和 Flow 步骤中的相对路径均按命令调用目录解析，文件按给定顺序传入。

### 在当前页运行 TypeScript

需要自定义检查时，把下面的代码保存为 `links.ts`。脚本通过 Playwright 直接统计 `qa` 当前页上的链接数量。

```ts
export default async function ({ page }) {
  return page.getByRole("link").count()
}
```

```bash
boathook --json --session qa \
  run ./links.ts
boathook --json --session qa \
  screenshot take --out page.png
```

脚本可以导入项目依赖，参数为 `{ page, context, input, args, signal }`。用 `--input-json` 传入数据，把 `signal` 交给支持取消的操作。

Agent 可以用 `boathook --json --llms-full` 获取命令目录。 用 `boathook skills list` 查看随版指南，用 `boathook skills get core` 离线读取，用 `boathook skills path core` 获取保存对应版本 `SKILL.md` 的目录。`--json` 等全局选项放在命令前。截图、trace 和插件文件列在 `attachments` 中，每项含 `name`、`path` 和 `contentType`。命令失败时仍会返回已生成的附件。Flow 的 JSON 报告按步骤记录附件。

## 会话配置与插件

插件按需安装。例如，[headers](packages/headers/README.zh-CN.md) 可以给单个会话设置请求头。省略域名过滤条件时，规则对该会话访问的所有主机生效。

```bash
boathook plugin install @boathook/headers
boathook session start preview --plugin headers
boathook --session preview \
  plugin headers set x-debug-mode preview
boathook --session preview \
  plugin headers list
```

启动时用 `--plugin ID` 或 `--config-json` 选择插件。运行中用 `--session NAME` 配合 `plugin enable ID` 或 `plugin disable ID` 启停插件。插件配置变更会保存到会话。[插件 SDK](packages/plugin-sdk/README.zh-CN.md) · [插件示例](examples/plugin-example.ts)

### Chrome 启动参数

首次安装时，发行包安装器和 `setup.sh` 会在文件缺失时创建 `~/.boathook/config.json`。指定状态目录时使用 `$BOATHOOK_STATE_DIR/config.json`。重装和升级保留已有文件。

```json
{"browser":{"chrome":{"args":["--disable-features=LocalNetworkAccessChecks"]}}}
```

要保留 Chrome 的本地网络访问检查，把文件中的 `browser.chrome.args` 设为 `[]`，对之后创建的会话生效。也可以只为一个新会话取消默认参数。

```bash
boathook session start plain --config-json \
  '{"browser":{"chrome":{"args":[]}}}'
```

<details>
<summary>覆盖启动参数或刷新已保存的配置</summary>

会话传入的数组会整体替换本机数组。省略该字段时沿用本机默认值。会话中的所有浏览器都使用保存的设置。要重新读取本机默认值，运行 `boathook session restart NAME --config-json ...`，提交包含插件在内的完整配置并省略 `browser.chrome.args`。

```bash
boathook config validate --config-json '{}'
boathook session start custom --config-json '{"browser":{"chrome":{"args":["--lang=en-US"]}}}'
```

每项只填一个可信的 `--flag` 或 `--flag=value`。boathook 按顺序交给 Patchright，由 Chrome 处理重复开关。`--disable-features` 等开关可能覆盖上游默认值。参数会出现在进程和会话文件中，请勿传入凭据。用户资料、调试连接、实例标识、无头模式、用户代理和代理服务器由 boathook 管理。

</details>

## 升级已安装的版本

在 Linux x86-64 上先运行 `boathook upgrade --check`，再运行 `boathook upgrade`。在 macOS 上下载 [install.sh](https://raw.githubusercontent.com/Mobiwuhu/boathook/main/install.sh)，然后在终端运行 `bash install.sh --latest`。

安装器先检查兼容性，再询问是否停止运行中的会话。旧版 CLI 保存并停止会话后，安装器才会切换版本。校验或关停失败时，旧版继续生效。用 `boathook session start NAME` 逐个重开会话。

<details>
<summary>本地发行包、兼容性预检和无人值守升级</summary>

- 在解压后的发行包中用 `bash install.sh --dry-run` 检查 Chrome、标签页文件和插件入口。用 `bash install.sh` 安装。重装同一版本会复用已有文件。
- 在 Linux 上使用 `boathook --json upgrade --check` 查询已安装和可用版本。用 `--repo OWNER/REPO` 指定发行仓库，或用 `--archive PATH` 指定本地发行包。
- 确认可停止所有运行中的会话时，才给安装器或 `boathook upgrade` 传入 `--yes`。

</details>

## 参与开发

使用 [`.bun-version`](.bun-version) 指定的 Bun 版本。从源码安装时运行 `bash setup.sh`。若要复用已安装的 Chrome，先设置 `BOATHOOK_CHROME_EXECUTABLE`。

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

最后两条命令会使用 Chrome、独立的用户资料和本地测试服务。网络测试还需要 OpenSSL。

安装 Java 和 [TLC](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4) 后，可运行[有界模型检查](test/model/SessionControl.tla)，验证选页、命令顺序和清理行为。`parallel` 场景展示两个标签页并行调用浏览器的轨迹。`observe` 检查跨页观察只使用空闲标签页，`unsafe-read` 展示移除这一条件后的并发冲突。

```bash
export BOATHOOK_TLC_JAR=/absolute/path/to/tla2tools.jar
sh test/model/check.sh
sh test/model/check.sh parallel
```

</details>

### 架构

[软件地图](docs/model.c4)及其[视图](docs/views.c4)展示一条命令如何从 CLI 到达标签页，以及会话存储和插件生命周期。调整组件边界、状态归属或依赖关系前，先更新模型并预览。

```bash
bun x --bun likec4@1.61.1 validate --max-warnings 0 .
bun x --bun likec4@1.61.1 start .
```

### 自动发版

`main` 通过 CI 后，[发版流程](.github/workflows/release.yml)按上次发布以来的最高级别统一升级 CLI 和两个 npm 包。按 Conventional Commits 约定，`fix` 升 patch，`feat` 升 minor，`!` 或 `BREAKING CHANGE:` 尾注升 major，`0.x` 同样适用。仅有维护提交时跳过发布，标记了破坏性变更的除外。Squash 合并时保留类型和破坏性标记。

## 许可证

boathook 采用 [MIT 许可证](LICENSE)。
