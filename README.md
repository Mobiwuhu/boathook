<h1 align="center">
  <img src="assets/readme/boathook.svg" width="100%" alt="boathook — one Chrome session named qa with two tabs, home and docs">
</h1>

<div align="center">

[简体中文](README.zh-CN.md) · [Install](#quick-start) · [Tabs](#name-and-target-tabs) · [Checks](#combine-page-checks) · [Plugins](#session-configuration-and-plugins)

</div>

**boathook** is a Chrome automation CLI for developers and AI agents. Start a session in one terminal and target its tabs by name from another. Shell commands and Playwright scripts share the same browser. Each session has its own profile.

## Quick start

Install the [latest release](https://github.com/Mobiwuhu/boathook/releases/latest) on Linux x86-64 or macOS (Apple Silicon or Intel). The installer downloads Chrome for Testing; FFmpeg is included in the release. The CLI includes a package manager for plugins.

```bash
bash -o pipefail -c '
  curl -fsSL https://raw.githubusercontent.com/Mobiwuhu/boathook/main/install.sh |
    bash -s -- --latest
'
```

> **Session retention** · A fresh install stops regular sessions after one idle day and deletes their data after seven idle days. [Change or disable these defaults](#automatic-stop-and-removal).
>
> **Local network access** · A fresh install disables Chrome’s local network access checks for all sites in new sessions. [Restore the checks](#chrome-launch-arguments) before visiting untrusted sites.

Add `~/.local/bin` to your `PATH` if needed. Open a page and inspect the accessibility tree.

```bash
boathook session start qa \
  --url https://example.com
boathook --session qa snapshot --selector a
```

```text
[page] "Example Domain"

@e1 [link] "Learn more"
```

Use the ref printed in your snapshot. For example, `boathook --session qa assert visible @e1` checks the link above. A ref follows the original node if the page reorders elements or changes only the URL fragment. Get a new snapshot after a reload, node replacement or frame switch. Only refs in the latest view are valid. A surviving node can keep its ref when its role and name stay the same. In a virtualized list, verify the row key before writing because one DOM node can represent different records.

The default view shows the accessibility tree. Use `-i` or `--interactive` for controls, headings, status and dialogs. `--selector CSS` scopes the tree to a unique element in the selected frame. `--depth N` limits the displayed depth starting at 0. `--compact` removes unnamed grouping containers while keeping their contents. `--urls` adds resolved HTTP(S) link destinations without credentials, queries or fragments. The default scope follows a visible modal. Explicit background scopes are read-only and have no refs.

Search the current view without clicking. `boathook --json --session qa snapshot --regex '^Save' --max-results 2` shows the first two matches with their ancestors and neighboring siblings. Use `--text save` for a case-insensitive substring. Regular expressions are case-sensitive. Both check names, hints and link destinations shown by `--urls`. Form values are excluded from matching.

`data.search` reports `total`, `shown` and `truncated`. Each hit has a zero-based `matchPath` in the view before filtering. Only hits can have refs. A limit of one still reports the full count. Check it before choosing a target. Search replaces previous refs even if it finds nothing.

For read-only polling, add `--since SNAPSHOT_ID` to the same `--json` snapshot command. Pass the latest `data.snapshotId` from this tab. If the same document, view and driver nodes still match, `kind: "unchanged"` omits `nodes` and returns `baseSnapshotId`, `baseRevision`, the new ID and revision, and `refsInvalidated: true`. Keep the previous content, discard all refs and use the new ID for the next poll. A different or expired baseline returns a full result. Omit `--since` to get actionable refs.

Use `snapshot --delta` when you need to keep working with the refs. It shares the latest view on this tab with `--observe`. Both omit form value previews, so a field edit alone can leave the view unchanged. Use `get value` to check a field. Use search and `--since` separately from `--delta`.

### Compare two URLs

```bash
boathook --session qa diff url https://baseline.example.com/page https://current.example.com/page --screenshot
```

`diff url` compares document structure in temporary tabs and leaves your active tab and its refs intact. Add `--screenshot` for a pixel comparison or `--full` for full-page screenshots. `--threshold` sets per-channel color tolerance from 0 to 1 (default 0.1). Structural changes are reported separately.

## Name and target tabs

With `example.com` still open, name its tab `home`. Opening `docs` makes it the current tab.

```bash
boathook --session qa tab rename home
boathook --session qa tab new \
  https://docs.github.com --name docs

boathook --session qa --tab home title
# Example Domain

boathook --session qa title
# GitHub Docs
```

**`--tab` targets one command.** Reading the title of `home` leaves `docs` selected. Omit `--tab` to use the current tab. Run `boathook --session qa --tab home tab switch` to bring `home` to the front in Chrome and make it the default for subsequent commands.

To keep a script on the same tab across commands, capture its ID once. The tab keeps that ID when renamed. If it closes, using the stored ID returns `TAB_GONE` even when another tab takes the old name. Omit `--tab` to return to the current tab. The JSON result of `tab switch` reports `tabId`, `name` and `activeTabId`. A targeted action such as `--tab home click #save` leaves both selections in place. Selecting a tab manually in Chrome leaves the CLI default unchanged.

```bash
TAB_ID=$(boathook --json --session qa tab list | bun -e 'const { data } = await Bun.stdin.json(); const tab = data?.find(({ name }) => name === "docs"); if (!tab) process.exit(1); console.log(tab.tabId)')
boathook --session qa --tab "$TAB_ID" title
boathook --session qa --tab "$TAB_ID" snapshot
boathook --session qa title
```

Tabs share sign-in state and plugins. Commands on different tabs can run in parallel. Commands on the same tab run in order through cleanup. Scripts, changes to the tab list or selection, and shared configuration updates reserve the session.

`a11y audit` and `seo` without a URL run on the selected tab. `seo URL` reserves the session. `video status` reads the last confirmed recording state. Screenshot, trace, video and VRT inventories read the files visible at the time of the query. These status and inventory queries skip the browser queue.

### Control background tabs

By default each tab emulates focus and visibility, including for scripts using `run-code`, without changing the selected Chrome tab. This can increase CPU use and change how sites respond to visibility and focus. Use `tab keep throttled` to opt a tab into Chrome's native background scheduling. In that mode built-in input actions temporarily emulate focus, but scripts using `run-code` are subject to native throttling. Use `tab switch` to resume a frozen tab in front or `tab keep throttled` to resume it in the background.

Use `tab keep live` to restore the default focus emulation. Use `tab keep frozen` to pause a hidden tab and `tab keep throttled` to resume it under Chrome's native background scheduling. `tab switch` restores native scheduling for frozen tabs and preserves a `live` policy. The background policy expires when the tab closes or the session restarts; newly created tabs start in `live` mode.

boathook enables focus emulation when it registers a page. `tab new` waits for registration before navigation. A popup opened by a website can run its first scripts before registration, so its initial focus and visibility reads are not guaranteed to be emulated.

```bash
boathook --session qa --tab home tab keep live
boathook --session qa --tab home tab keep frozen
boathook --session qa --tab home tab keep throttled
```

Chrome can still slow down background rendering and pointer input with focus emulation enabled.

### Recover after a timeout

Queueing and execution have separate timers. `commands.timeout` sets the queue limit and the execution limit for actions without their own default, including plugin commands. New sessions default to 25 seconds. Reopening a session keeps its saved timeout.

These actions have their own execution limits. For them, `commands.timeout` changes only the queue limit.

| Action | Default execution limit |
| --- | --- |
| `back`, `forward`, `reload` | 10 seconds |
| `trace stop` | 30 seconds |
| `benchmark`, `video stop` | 60 seconds |
| `goto` | 60 seconds for `DOMContentLoaded`, then up to 5 seconds for `load` |

Each step uses the time left in the command. For example, `login` can spend up to 5 seconds looking for a preferred field or button before trying another name. Once a fill or click starts, a timeout ends the attempt. Check the page before retrying.

Chrome can still finish a navigation after a timeout. Reloading immediately can interrupt that navigation. Check `url` and `snapshot` first.

Pass `--timeout` in milliseconds before the command to override both limits for one call. With `boathook --session qa --timeout 90000 goto https://example.com`, the navigation still has 90 seconds to run after waiting 20 seconds in the queue. The CLI allows time for both phases plus one second for the reply, up to the timer limit.

Check `activeCommand.phase` with `boathook --json session status qa`. The command is `running` during execution and `draining` while finishing cleanup after a timeout. A command that times out in the queue never runs. An execution timeout normally returns `COMMAND_OUTCOME_UNKNOWN`. Check the result before retrying a write. boathook never replays a command automatically. If the CLI disconnects during a `click` or `dblclick`, the driver cancels any remaining wait for the element to become actionable. Input already dispatched to Chrome may still take effect.

On timeout or unexpected CLI disconnect, boathook terminates the worker for `run-code`. Whenever a script ends, boathook cancels its pending driver operations, including clicks and fills still waiting for a matching element. Await every action you want the script to complete.

For ordinary browser calls and plugin commands, boathook stops waiting and revokes permission to issue new browser actions. The tab and session stay open. A later command can start before the old reply arrives, even on the same tab. A click, navigation, script in Chrome or network request already dispatched may still take effect. A synchronous loop inside the document can still block that page.

A queued session command can delay later work on every tab. In `boathook --json session status qa`, match the tab IDs in `data.queued.barrier.waitingFor` to `data.running` to see which commands the first queued session command is waiting for. `data.queued.count` counts all waiting commands.

On cancellation, boathook stops waiting for downloads, crawl intervals and subscriptions. Dialog replies, driver cleanup and closing temporary pages share one second of cleanup time per browser operation. Held input has separate recovery rules. A plugin update can stop waiting for page preparation. Once the plugin starts applying changes, the session stays reserved until the update commits or rolls back.

If the caller times out or disconnects during an update, queued and new browser commands return `CONFIG_UPDATE_PENDING` without running. Check `data.configurationUpdate` for the plugin, stage (`apply`, `persist` or `rollback`), elapsed time and `stalled` flag. A confirmed commit or successful rollback lets you submit new commands. If the update never returns or rollback fails, use `boathook session restart qa`. Restarting can discard unsaved page changes.

Plugin code runs in the daemon and may continue its own asynchronous work after cancellation. If the daemon's event loop cannot process a command timeout within 10 seconds of its deadline, the watchdog can terminate the session. This grace period leaves the command timeout and the 5-second wait for active commands during explicit shutdown unchanged. The CLI may report `SESSION_DISCONNECTED`. Reopen saved tabs with `boathook session start qa`. Unsaved page state can be lost.

### Test the network and layout

`offline on` blocks network access on managed pages, including new tabs. Cached responses can still load. `throttle` sets limits on one tab. Reconnecting keeps that tab's limits until you turn them off or close it. A session restart clears both settings.

```bash
boathook --session qa throttle --latency 800
boathook --session qa offline on
boathook --session qa offline off
boathook --json --session qa throttle status
boathook --session qa throttle off
```

`responsive` loads the current URL or `--url` in a temporary page. `vrt baseline` and `vrt check` also use temporary pages, leaving the selected document and viewport untouched. Repeat ad hoc `--url` values when checking baselines.

`diff url`, `responsive` and VRT fail on HTTP error responses. VRT validates its configuration and finishes all captures before replacing baseline images. Use the exact baseline name shown by `vrt list` for `vrt update`.

### Hold a key or mouse button across commands

```bash
boathook --json --session qa --tab shop keydown Shift
boathook --session qa --tab shop --input-hold ID press ArrowDown
boathook --session qa --tab shop --input-hold ID keyup Shift

boathook --session qa --tab shop mouse move 50 100
boathook --json --session qa --tab shop mouse down left
boathook --session qa --tab shop --input-hold ID mouse move 350 250 --steps 12
boathook --session qa --tab shop --input-hold ID mouse up left
```

Replace `ID` with `data.inputHold` from the preceding press receipt. Use the same tab by name or by the receipt’s `tabId`. A hold can contain one key and one mouse button. The second press uses the original ID and deadline. A mismatched or repeated release returns an error without dispatching input. Other callers can work on different tabs. Actions that could release held input as a side effect require releasing it first.

A hold expires in 10 seconds. Pass `--hold-for MS` on the first press to set up to 30 seconds. Use `--input-hold ID input cancel` to release both inputs. Navigation, tab close, session stop, timeouts and failed input actions also clean up holds. A mismatched release leaves the original hold intact. On expiry or timeout, boathook blocks new input and allows up to 1.5 seconds for the in-flight press or move to settle. Without an acknowledgement it keeps the input blocked and does not guess when to release the button. Other tabs can still run page commands. Chrome can throttle each step on a background tab. Use fewer `--steps` for a held move when the path is unimportant. If a held key or button cannot be released, boathook keeps the tab open and blocks reuse of that hold. Close the affected tab with `tab close` before continuing.

If a command returns `INPUT_HELD`, use the ID from the current press for follow-up input or wait for automatic release. Check the page before retrying. With `--json`, `error.details` includes `tabId`, `kind` (`mouse`, `keyboard` or `both`), `button` when applicable, `expiresAt` (Unix milliseconds) and `remainingMs`. A session-wide command lists the blocking tabs in `error.details.holds`. The countdown estimates time until expiry. It is `null` when release is unconfirmed. The error omits the hold ID and key value.

### Navigate, read and evaluate a page

Use `session start NAME --url URL` to open the first page of a named session and `goto URL` to navigate the selected tab. `goto` reports the final URL, title, actual HTTP status, and any redirect hops. A completed navigation to an HTTP error page still returns its status and document. A failed request returns a navigation error. Same-document and other navigations without an HTTP response carry a null status in JSON.

By default, `goto` allows 60 seconds for `DOMContentLoaded`, then waits up to 5 more seconds for `load`. If only that second wait times out, the navigation still succeeds. With `--timeout`, the first stage can use the entire execution budget. The second stage uses up to 5 seconds of the time left. Use `wait` for a specific element when the application renders asynchronously.

boathook disables Chrome's back/forward cache to keep iframe references valid after history navigation. Going back or forward across documents may reload the page and reset in-memory state.

`text` reads the selected document’s visible body text, up to 50,000 UTF-16 code units. Pass a selector or snapshot ref to read one element.

`eval` accepts a JavaScript expression or up to 128 KiB of UTF-8 through `--stdin`.

```bash
boathook --json --session qa goto https://example.com/guide
boathook --session qa text
boathook --session qa eval --stdin <<'JS'
const headings = [...document.querySelectorAll('h1, h2')];
headings.map(heading => heading.textContent);
JS
```

### Inspect requests and page errors

`network requests` lists the selected tab’s latest 500 requests and connections, including pending and failed requests. `--filter` matches a regular expression against the displayed URL, with query values redacted. Combine it with the resource type, HTTP method, or status filters. Status can be an exact code, class or range. Escape regex metacharacters to match them literally, as in `--filter 'api\.example\.com'`.

Use the returned ID with `network request` to inspect details, including the header names and values provided by the browser. The default `--content none` skips the body. Use `text` for a text preview or `all` to include binary in Base64. Previews require a response that Chrome still retains, with a known uncompressed size up to 64 KiB and no compression. Larger responses return `responseBody: null` and a `responseBodyHint` pointing to `network response-body ID` for the full body.

Use `network request-headers`, `network response-headers`, `network request-body` or `network response-body` with the same ID to read one part. The body commands read what Chrome can supply. Text goes to stdout, and binary response bodies are saved as files. Add `--filename` to save a part to a caller-selected file. With `--json`, a saved file returns its path and an unavailable body returns `null`. An open event stream must finish before its response body can be read.

`console --level error` filters console messages. `console --exceptions` shows uncaught JavaScript exceptions in this tab. Both can be read repeatedly. `console --clear` returns and clears the message history. `console --exceptions --clear` does the same for exceptions. Each history is independent of `--observe`.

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

Search history with a regular expression such as `network requests --filter '/api/save$'`. Change future traffic with a Playwright glob such as `intercept add '**/api/save' --method POST --status 503`. Fixed responses require `--status` or `--body`. A body alone defaults to 200. A status alone sends an empty body. `--content-type` sets the response MIME type and defaults to `application/json`. Mock responses can expose their body to exactly one HTTP(S) origin using `--allow-origin`.

**Upgrading from 9.5.0** requires replacing `--resource-type` with `--type` on `intercept add`. Add `--status 200` to scripts relying on an implicit empty response. Changing a rule’s method or types for the same glob returns `INTERCEPT_CONFLICT` and keeps the original rule. To cover both types in one rule, use `--type fetch,xhr`.

### Read WebSocket messages

```bash
boathook --json --session qa --tab edit network requests --type websocket
boathook --json --session qa --tab edit network request CONNECTION_ID
boathook --json --session qa --tab edit network frames CONNECTION_ID --direction received --content all
```

Reading an existing connection requires no rule. Every connection has its own ID. Check `socket.state` and the handshake in the request detail. Directions are relative to the page. Omit `--direction` to see both. The default `--content text` includes text and binary metadata. Use `none` for metadata only or `all` for retained Base64 binary payloads too. Each tab retains up to 1,000 messages and 4 MiB of payload. Individual messages over 1 MiB have metadata only. Check `evicted`, `truncated` and `unavailable` before decoding. Headers and messages may contain secrets.

Chrome can omit the payload of an outgoing Blob on a direct connection. An ambiguous binary send has `unavailable: true`, `bytes: null` and no content. To capture future Blob sends, register the rule below before the page connects, then reconnect. `--passthrough` forwards matching new connections unchanged in both directions to the **real server** and records messages within those limits without a handler script. It cannot recover earlier messages. Removing or replacing the rule closes its connections.

```bash
boathook --session qa --tab edit intercept add '**/ws' --type websocket --passthrough
# After the page reconnects and sends a message, use the new connection ID
boathook --json --session qa --tab edit network requests --type websocket
boathook --json --session qa --tab edit network frames CONNECTION_ID --direction sent --content all
boathook --session qa --tab edit intercept remove '**/ws'
```

Run `network requests --clear` without filters to erase HTTP records, finished connections, messages and handshake headers, and reset message counts. Open and connecting sockets keep their IDs and record new messages. Rules and their cumulative counts stay in place.

### Mock one tab across commands

Use a dedicated test tab and trusted local JS or TS files. Handlers have your OS permissions. File paths resolve from the caller’s directory. These examples assume an edit page that posts a title for plan 42 and reads its details, or connects to `/ws`. Trigger the page actions after registering each rule and before removing it.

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

[plan.js](examples/plan.js) exports `(route, request)`. It replies 503 once, then 200, and changes only the title on the next detail GET. Check the page’s error before retrying. Match the request’s `interceptions` to the rule ID. A local `mocked` response with `upstream: not_sent` does not establish persistence. Service Workers and the first request of a popup can escape page routes.

- HTTP rules use a Playwright URL glob. Add `--method POST` or `--type xhr,fetch` to narrow the match. Choose a fixed response, `--abort`, or `--handler FILE`. The newest match runs first. Use `route.fulfill()` for a local response or `route.abort()` to cancel. Only `--allow-origin` can grant cross-origin reads of mock responses.
- To transform a response, use `route.fetch({ maxRedirects: 0 })` once, then fulfill or abort. This is restricted to same-origin GET requests in sessions without plugins, excluding navigations and event streams. The API client bypasses browser plugin rules. Dynamic bodies are limited to 4 MiB after decoding. The original request cannot be forwarded again.
- WebSocket rules require `--type websocket` with exactly one of `--abort`, `--passthrough` or `--handler FILE` and only apply to new connections. For local echo, export `ws => ws.onMessage(m => ws.send(m))` as the default. [events.ts](examples/events.ts) calls `ws.connectToServer()` and drops the first matching server push. A listener owns forwarding in its direction. A dropped push stays visible with `action: dropped` and does not count as received.
- `intercept list` counts a proxy as `pending` until the browser opens the upstream connection. A successful handshake counts as `fetched`. A rejected handshake increments `failed` and records the connection ID in `lastError`. Each connection preserves the send order of Blob, text and buffer messages. A normal close waits up to the session command timeout for accepted messages to finish. Explicit rule removal cancels pending work.
- Each rule keeps its own module state through reloads. Same-pattern registration replaces the handler after loading. Remove it first to change the method or resource scope. Removal, replacement and `intercept clear` close the affected routed sockets. Closing the tab releases its rules. Each request or message uses the session’s `commands.timeout`. A thrown error or missing HTTP decision fails the operation. A timeout or worker exit leaves the rule `faulted` and blocks matches until replacement or removal.

### Rewrite an outgoing HTTP request

**This sends a real request.** [rewrite.js](examples/rewrite.js) changes plan 42’s priority to `P0` before sending a POST. Use a local test server. Register the rule before submitting the form in the same tab.

```bash
boathook --session qa --tab edit intercept add 'http://127.0.0.1:3000/api/plan/save' --method POST --handler ./examples/rewrite.js
```

- `route.continue(options)` sends through the browser and skips later matching rules. `route.fallback(options)` passes edits to the remaining rules, then to the browser if none handles it. As in Playwright 1.66, later rules see the updated URL and method. If an in-flight request reaches a rule that was replaced or removed, it fails with `REMOVED`.
- Both accept `url` (absolute, same HTTP or HTTPS scheme), `method`, `headers` and `postData` (string, Buffer or JSON value). Supply the full header set, for example `{ ...request.headers(), 'x-test': '1', 'x-old': undefined }`. The browser controls restricted headers such as `Cookie` and `Host`. Set the content type explicitly for JSON. After `route.fetch()` only fulfill or abort.
- `network request ID` shows the original page request and each decision’s `overrides` field names. `continued` means the browser was instructed to send the request. Check the response and read back the result before assuming a write succeeded.

### Inspect and reset browser state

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

Console reads preserve the selected tab's history. `console --clear` returns and empties that tab's console history. Use `--level` separately.

`cookies get` lists session cookie metadata with values omitted. For setting or clearing cookies, `--url` must match the selected tab's top-level HTTP(S) origin. Set creates a host-only cookie at `--path` (default `/`), with optional `--expires` in Unix seconds, `--secure`, `--http-only` and `--same-site Strict|Lax|None`. Clear targets the host's unpartitioned, host-only cookies. Use `--path` and `--name` to narrow the selection. Cookies are shared across ports on the same host.

Both `storage local` and `storage session` support `get [KEY]`, `set KEY VALUE` and `clear [KEY]`. A single-key JSON read returns `""` for an empty string and `null` for a missing key. Bulk reads list keys by default. Add `--values` to include values. Writes and clears require `--origin` matching the selected tab's top-level document. Local storage is shared by tabs at that origin. Session storage is scoped to that tab and origin. Use `--dry-run` to see the number of affected keys before clearing, or `--` after the options to pass keys or values that start with a dash.

`auth-state save FILE` writes a private snapshot of cookies and local storage. `auth-state load FILE` merges those entries through temporary documents and reloads the selected page at its original URL. Other storage keys are preserved. Keep the file out of version control.

### Set a viewport or device

`viewport set` changes the selected tab and the default for future tabs. The command and the display options on `goto` reserve only the selected tab. Other tabs can keep working. Display changes are ordered with new tabs. A failed or cancelled change leaves the default unchanged. Rollback waits at most one second. Check `viewport get` before retrying because Chrome can still apply an earlier request. `tab new` applies the default before navigation. A popup opened by a page can make its first request and run scripts before registration. Use `tab new` when first-load behavior matters. Restarting the session restores the startup defaults.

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

Use `devices list` to see the installed catalog. Chromium emulates screen size, mobile layout, touch, pixel ratio and user agent. For example, an iPhone 14 with a device-width viewport and initial scale 1 shows 390×844 CSS pixels and a 1170×2532 image. Desktop sizes, including `--preset mobile`, change dimensions and clear device emulation. `goto` takes one of `--viewport WxH`, `--preset` or `--device`. A later navigation failure leaves the applied setting in place.

`viewport get` reports actual geometry, the applied profile and new-tab defaults. JSON also includes `driver` and `differences`. Check `actual` after a script, plugin or external CDP client changes the page. Those changes do not update the defaults. A driver can still report its old size.

`screenshot take` captures the viewport by default. Use `--full` for the whole page. Very tall pages fall back to the viewport and report `truncated: true`. Use `--selector CSS_OR_REF` to capture one element in the selected frame. The crop uses main-page CSS coordinates. Replacing the original node invalidates its image even if its size and position match. JSON reports the CSS capture rectangle, encoded pixel dimensions, scroll position, visual viewport and a per-tab `screenshotId`. Only the latest stable image is eligible for coordinate lookup. Recapture after navigation, scrolling or resizing, or if `usable` is false. DOM references use a separate `snapshotId`. Prefer an element reference when the layout can change during a click.

Use `boathook --session qa video start` to record the current CLI tab or `boathook --session qa --tab red video start` to record the tab named `red`. Clicking a Chrome tab leaves the CLI selection unchanged. Recording stays on the chosen tab even after you switch tabs. Each session supports one recording at a time. Save it with `boathook --session qa video stop --out demo.webm` (or `--out demo.mp4` for H.264 MP4 via `ffmpeg`). With `--json`, read the saved file’s absolute path from `data.path` or the `video/webm` / `video/mp4` entry in `attachments`.

Use `video start --size 640x480` to set the frame size and `--fps 6` to record at six frames per second (1–60, default 25). WebM uses the bundled recorder at the requested frame rate. When `trace start --screenshots` is already active, the recorder shares its frame size. `video stop` reports the actual dimensions.

Add `--cursor` to show a red pointer, motion trail and click ripples in the video and screenshots taken during recording. The overlay ignores clicks, stays out of accessibility snapshots and disappears when recording stops. The cursor setting has no effect on step collection.

Put the global `--step` option before an action command. On a page with a save button and a confirmation message, you can label the click and the check separately.

```sh
boathook --session qa video start --title 'Save draft' --cursor
boathook --session qa --step 'Click Save' click '#save'
boathook --session qa --step 'Check confirmation' wait '#saved'
boathook --session qa video mark 'Review complete'
boathook --json --session qa video stop --out demo.mp4
```

`--step` records actions confirmed before the recording ends. Page commands and scripts match their primary tab. Supported session actions match the session. Commands still run if no recording matches. A script counts once on success, and a plugin configuration change counts once after commit. `video mark` inserts a marker directly and requires an active recording. Keep secrets out of titles and labels since they travel with the recording or receipt.

For MP4 and annotated WebM, the stop receipt includes two lists with times in seconds. `data.actions` preserves each step and marker with its trigger time `at` and suggested frame time `t`. `data.actionTimestamps` combines nearby frame suggestions, so the lists can differ in length. Frame times do not guarantee the application has settled. Automatic hints use only command names or anonymous navigation events. The receipt flags a failed timeline write with `timelineIncomplete: true`.

The daemon keeps the timeline in memory until the recording ends. It retains every explicit step and marker, plus up to 4,096 automatic hints. Turning off diagnostic logs leaves recording active.

MP4 embeds the optional `title` and a `boathook_actions` tag containing version `v: 2`, frame suggestions `t` and `actions`. Each entry uses `k` and `l` for the receipt's `kind` and `label`. WebM carries no embedded timeline. Keep the JSON receipt if you need the annotations. Plain WebM receipts omit both lists.

The release includes FFmpeg with libx264 for MP4 export; the same executable also records WebM. Set `BOATHOOK_FFMPEG` before starting a session to select another encoder. Source checkouts use `ffmpeg` from PATH. If the executable is missing, the recording stays active so you can save it as WebM. If encoding fails after recording stops, the error gives the original WebM path and the destination stays untouched.

Use `--annotate` to label elements from a fresh interactive snapshot. The JSON receipt maps each printed number to its element ref and includes the matching `snapshotId`. Crops apply the selected frame. Main-page markers use the snapshot’s rounded CSS pixel bounds. For elements inside frames, boathook asks the driver for bounds relative to the main page. The encoded image reflects the device pixel ratio.

```bash
boathook --json --session qa screenshot take --annotate --out controls.png
boathook --session qa screenshot take --out baseline.png
boathook --json --session qa diff screenshot --baseline baseline.png --threshold 0.1 --output diff.png
```

Use a `.png`, `.jpg` or `.jpeg` extension to select the file encoding. `diff screenshot --threshold` sets per-channel color tolerance (default 0.1). The receipt includes the changed-pixel percentage and any dimension mismatch. Capture a matching viewport or element for the baseline.

### Record and replay a trace

Start recording before navigation so the trace includes the page's stylesheets and images. Select an action in the viewer to inspect the DOM, screenshots and network requests around it.

```bash
boathook --session qa trace start --screenshots --snapshots
boathook --session qa goto https://example.com
boathook --session qa trace stop --out trace.zip
boathook --session qa trace view trace.zip
```

The executable includes the Trace Viewer. Playback works offline and uses the same driver version as recording. Omit `--out` to save in the session's trace directory, then use `trace view --latest`.

On a desktop, closing the viewer window stops the default viewer. With `--port 9300` or on a headless machine, open the printed loopback URL and stop the server with `kill PID` using the reported PID. The server exposes only viewer assets and the selected recording. Traces can contain private page and network data.

### Read elements

Use one CSS match or a current snapshot reference in the selected frame. If a selector matches multiple elements, narrow it down or use `element-count` and `extract select` to inspect the collection. Both commands search open shadow roots.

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

`text [target]` reads rendered text. `html` returns the document, `html TARGET` includes the element itself, and `html TARGET --inner` reads its contents. Raw HTML can include private data. `attr TARGET` returns `data.attributes` keyed by name. A newline or `=` stays inside the value. Masked attributes have a `null` value and their names appear in `data.redacted`. `attr TARGET NAME` returns `data.value` and distinguishes an empty string from a missing attribute (`null`) or a masked value (`null` with `redacted: true`). `get value` reads the live control value. Value and value-attribute reads mask passwords, hidden and file inputs, one-time codes and payment fields.

`get box` reports CSS pixels relative to the main viewport, including frame offsets, plus the frame index and device pixel ratio. Omit the property from `get styles` to list all computed styles. `is visible`, `is enabled` and `is checked` return booleans. A hidden element returns `false` for visibility. A missing target is an error.

Pass custom properties such as `--accent` directly.

### Work inside a frame

Each tab remembers its selected frame while it is open. Use `frame list` to see the selection. Pick a frame by index, name, unique URL substring or an iframe selector in the selected document.

```bash
boathook --session qa frame list
boathook --session qa frame switch --selector '#checkout'
boathook --session qa eval 'document.title'
boathook --session qa snapshot
boathook --session qa wait '#submit'
boathook --session qa frame main
```

DOM actions and element waits use the selected document. If the frame disappears, select another frame or run `frame main`. Take a new snapshot after switching. Navigation, full-page screenshots, `run-code` and plugins use the whole tab.

`title` and `url` read the top-level page. Conditions in `wait` and `assert` use the selected document’s URL and text. Body text comparisons are case-sensitive, including in health checks.

### Wait for a page condition

`press` returns after sending the keys. Use `wait` to check for the expected URL, element or text after the action.

Choose one wait mode. A selector accepts visible, hidden, attached or detached, and defaults to visible. An absent element satisfies hidden and detached. Text checks a case-sensitive substring of visible body text. URL checks a literal substring unless it contains an asterisk, which matches any characters in a whole-URL glob. Set `--url-match substring` to search for a literal asterisk or `--url-match regex` to use JavaScript regex source. Load waits observe the selected document’s current state. `--fn` evaluates a synchronous expression in the selected document’s main world. Use `networkidle` on pages that become quiet. Set global `--timeout` before `wait` to change its execution budget.

Single-element actions, reads, waits and assertions reject multiple matches. A missing selector can satisfy a negative visibility or detachment check. A stale `@ref` fails the check. A wait can observe an attached node disappearing after the wait starts. Take a new snapshot to refresh it. `assert element-count` counts every match.

```bash
boathook --session qa wait '#summary' --state attached
boathook --session qa wait '#spinner' --state detached
boathook --session qa wait --text 'Welcome back'
boathook --session qa wait --url '**/dashboard'
boathook --session qa wait --load domcontentloaded
boathook --session qa wait --fn 'window.appReady === true'
boathook --session qa wait 250
```

### Save a download

Use `download` to click a target in the selected frame and save a new file. To collect a download that a previous action started, run `wait --download` in the same tab.

```bash
boathook --session qa download '#export' ./report.pdf --expect-type application/pdf
boathook --session qa click '#export-csv'
boathook --json --session qa wait --download ./rows.csv --expect-min-size 1 --expect-max-size 5242880
```

Each tab buffers its last 32 unclaimed events. Waiting takes the oldest one, or waits for the next event. A claim consumes one event even if validation fails. Closing the tab clears its queue. Without a destination, `wait --download` returns a temporary path valid while the browser context is open.

`download` ignores earlier events. For direct links it matches the link URL and its redirects. For a script button it takes the first new download on the tab. Use separate tabs for unrelated script downloads. Both commands check file size in bytes and infer MIME type from the suggested filename. These checks run before replacing the destination. Use global `--timeout` before the command to set the time limit.

### Target one element

Use a CSS selector, a reference from the latest snapshot, or an accessible name. These examples assume a page with a Save button, an email field and a country selector.

```bash
boathook --session qa find role button click --name Save --exact
boathook --session qa fill '#email' ""
boathook --json --session qa fill --name Email --exact 'user@example.org'
boathook --session qa select '#country' --by value US
```

For `click`, `dblclick`, `fill`, `focus`, `type`, `select`, `check` and `uncheck`, pass CSS or an `@ref` as the target, or use `--name NAME` to locate by name.

`--exact` distinguishes “Save” from “Save draft”. An ambiguous write fails. Choose a unique selector or give `--index N` (zero-based) for repeated matches. A reference tracks the original node through reordering and same-document history changes. Take another snapshot after a reload or node replacement.

Pass `""` to clear a field. Use `--` before literal text that starts with a dash. A fill receipt reports lengths without echoing the input. Check `data.warning` for `value_truncated`, `value_changed` or `value_unverified` in JSON output. Selection matches a value or an exact label. When a label denotes multiple values, use `--by value`. Use `--by label` to restrict matching to labels.

### Click, drag, and scroll

```bash
boathook --session qa dblclick '#row'
boathook --session qa click '#menu' --button right --modifiers Shift
boathook --session qa gesture drag '#card' --to '#lane' --steps 12
boathook --session qa hover '#save' --duration 250
boathook --session qa gesture tap '#save'
boathook --session qa mouse move 160 240 --steps 8
boathook --session qa mouse wheel -80 20
```

Use `hover --duration` to hold over an element. `gesture tap` sends a native touch. `gesture drag SOURCE --to TARGET` accepts CSS selectors and snapshot references at either end. A failed touch is never retried as a mouse click.

Clicks and drags resolve targets in the selected frame. Mouse coordinates use CSS pixels relative to the top-level tab viewport. Wheel deltas are vertical then horizontal, in pixels, and default to 100 and 0. The wheel is dispatched at the mouse's current position.

Click and double-click accept `--button` with `left`, `middle`, or `right`. Combine `Alt`, `Control`, `Meta`, and `Shift` with `+` or commas. Modifiers apply for the click and are released when it ends. Use `--steps` (1–240) to tune motion. A failed drag attempts cancellation before releasing the mouse. If a drag, touch, or temporary key cannot be released safely, reopen the tab before sending more input. Switching tabs only restores scheduling.

### Type text and set checkable controls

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

`focus` verifies which element has keyboard focus and reports its document in JSON. Like `fill` and `select`, `focus`, `type`, `check` and `uncheck` accept a CSS selector or snapshot reference in the selected frame. `type` appends at the end of the field. Use `--clear` to replace its contents and `--delay` to set the interval between characters in milliseconds. Pass text that starts with a dash after `--`.

`keyboard type` uses the current keyboard focus and generates key events for characters Chrome can type as keys. `keyboard inserttext` inserts a whole Unicode string in one operation, without key events. Both accept one text argument. `check` and `uncheck` return the resulting `checked` state and whether it `changed`. Repeating the same command on an already matching control sends no click. For a multi-select, pass each option as a separate argument. All requested values must resolve before any option changes.

### Find elements by what the page exposes

Use `find` in the selected document. The action defaults to `click`. Use `fill VALUE`, `check`, `hover`, or `text` to perform a different action. Semantic locators require one match.

```bash
boathook --session qa find role heading text --name 'Order summary' --exact
boathook --session qa find text 'Sign In' click --exact
boathook --session qa find label Email fill 'user@example.org' --exact
boathook --session qa find testid submit-button click
boathook --session qa find nth 0 '.result' text
boathook --session qa find nth 1 '.result' hover
boathook --session qa find nth -1 '.result' click
```

Role names are case-insensitive. The accessible name supplied with `--name` matches a case-insensitive substring by default. Visible `text` and associated `label` use case-sensitive substring matching. Add `--exact` to match a complete name, text or label. `find testid` always matches the full, case-sensitive ID.

`find nth` selects a CSS match in the current document by position. Indexes start at 0. Negative indexes count from the end, with -1 selecting the last element. The `text` action returns `data.text` and `data.truncated` in JSON.

### Scroll a page or container

```bash
boathook --json --session qa scroll down 300
boathook --json --session qa scroll right 90 --selector '#pane'
boathook --session qa scroll bottom
boathook --session qa scroll 40 250
boathook --session qa scrollintoview '#footer'
boathook --session qa scrollintoview @e123
```

Relative scrolling uses CSS pixels in the selected frame. `scroll up` and `scroll down` without a distance move one viewport height. Bare `scroll` scrolls down 300 pixels. Horizontal or container scrolling also defaults to 300 pixels. With `--selector`, only the matching container scrolls. The selector accepts CSS or an element reference. JSON returns signed displacements `x` and `y`, whether anything moved (`scrolled`), and whether the requested direction reached an edge (`atBoundary`). At the edge, repeating the same scroll gives zero displacement. `top` and `bottom` also reset horizontal position.

Use `scrollintoview` with a CSS selector or a reference from `snapshot` to bring the element into view through its containing scroll areas. Both commands take effect before the next command reads the page.

### Observe the result of a page action

```bash
boathook --json --session qa --observe click '#save'
boathook --json --session qa --tab checkout --observe run-code 'async page => { await page.keyboard.press("Shift+Enter") }'
boathook --session qa --tab "$TAB_ID" snapshot
```

`press Shift+Enter` sends the chord to the element with keyboard focus. Check the active editor first. Selecting a tab does not focus an input. Inside `run-code`, use `await page.locator("#editor").press("Shift+Enter")` to address a specific editor. `find` defaults to a click when the action is omitted. Use `text` for a read.

Place `--observe` before navigation, clicks, field edits, uploads, keyboard input, scrolling, gestures, `viewport set`, `eval`, `run-code` or a condition wait. Reads and `wait --download` keep their normal output.

For `run-code`, boathook collects requests and page errors on the tab selected when the script starts. It reads one snapshot there after the script returns, even if the script opened or focused another tab. Closing the selected tab preserves the script result and sets the observation status to `failed`. That tab’s snapshot cannot confirm a write on a different tab. Without `--observe`, scripts return their usual output.

When the top-level `kind` is `action`, check `data.action.status` even if `ok` is `false`. `not-started` means the action did not enter input setup or its handler. `unknown` means the action may already have taken effect. Check the target before trying again. The original error and exit status still apply. If observation was requested, `skipped` means no follow-up read ran. The network summary can still contain requests. An error before planning or a disconnected client can leave no action report.

After completion, `data.result` holds the original result. `data.observation.tabId` identifies the page read, including a new tab followed by the click. Read `data.observation.snapshot` the same way as `data` from `snapshot --delta`. Text output shows changed lines with `-` and `+`. In JSON, check `data.observation.snapshot.kind` before reading the tree.

- `full` supplies `nodes`. Replace the previous view. Expect this on the first capture, after navigation or a view change, and when the tree or patch is too large.
- `delta` supplies `patch`. Apply the operations in order to the previous `nodes` array. Each operation has `op` (`add`, `remove` or `replace`), a `path` array of zero-based indices and property names, and a `value` unless removing.
- `unchanged` omits both `nodes` and `patch`. Keep the previous tree and its refs.

For either short reply, match `tabId`, `baseSnapshotId` and `baseRevision` against the view you have, then save the new `snapshotId` and `revision`. Another client can advance this tab. On a mismatch, fetch a plain `snapshot` without repeating the action. Pass the latest ID before the next action, for example `boathook --json --session qa --snapshot-id "$ID" --observe click '#save'`, to reject a stale view before dispatch.

Observation uses up to 5 seconds of the remaining execution time. The network summary waits up to 1.5 seconds and reports pending requests, failures and page errors. It leaves console and network history intact.

`data.observation.network.requestIds` lists the first 20 HTTP requests that started on the observed tab during this window. `requests` counts them all and `truncated` flags omitted IDs. An observation timeout can still include the partial summary. Use `network request-body ID` and `network response-body ID` on that tab before history expires. Background traffic can overlap an action and delayed requests can start after the window. Check the target and the saved value even when `settled` is true.

If the action completed and observation reports `busy`, `failed` or `timeout`, check `data.observation.tabId` against `tab list`. Run `boathook --session qa --tab "$TAB_ID" snapshot` only if that tab is still open. A confirmed closure sets `data.observation.error.code` to `TAB_GONE`. If the tab is gone or its identity is uncertain, check the saved record by its business ID. Repeating the action could submit the form twice.

### Resume a session

Closing your terminal leaves Chrome running. When an idle timer expires or you run `session stop`, boathook saves the profile and tab URLs. Starting the same name reopens those URLs with their tab names, IDs, and current selection. Save unsent work before stopping.

```bash
boathook session stop qa
boathook session start qa
boathook --session qa tab list
```

<details>
<summary>Names, popups, and dialogs</summary>

- Session and template names take 1–64 ASCII characters. Start with a letter or digit, then use letters, digits, dots, hyphens, or underscores. Tab names follow the same rules, are case-sensitive, and must be unique in the session. Positions are for display only. The `t-` prefix is reserved for IDs.
- `tab list` shows positions starting at 1, IDs, names, last loaded titles, URLs, and the current tab. The list reads local metadata. Unknown titles appear as `null` in JSON. Use `title` for a live read. An explicit `--tab NAME` resolves to an ID on receipt. Renaming preserves that ID. If the tab closes while a command waits, the command returns `TAB_GONE`. Without `--tab`, selection happens when execution begins.
- In `--json --llms-full`, `scope` describes scheduling. A `sessionWhen` field names an option or argument that switches a page command to exclusive session access, such as `hard` in `reload --hard`. `target` controls page selection. `required` needs `--tab`, `page` defaults to the current tab, `inventory` checks a supplied tab without filtering, and `session` rejects `--tab`. For a conditional target, use `present` when the field is enabled and `absent` otherwise. If `enabledByDefault` is true, omitting the field selects `present`. For example, omit `--tab` when supplying a URL to `seo` or `responsive`.
- Session queries such as `tab list` and `video status` validate an explicit `--tab` and still report the whole session. Commands that change the session without using a page, including `offline on`, reject `--tab` before applying the change. Neither accepts `--snapshot-id` or `--input-hold`.
- Selecting a tab for a cookie or localStorage write chooses the source. Other tabs on the same origin can see the change. A script takes exclusive access to the session and observes its starting tab, even when it writes to another one.
- Popups join as unnamed tabs. `tab list` shows the opener for a live popup. A `click` on the current tab, directly or via `find`, follows one new tab when Chrome reports a single user gesture, the new page is ready, and the selection has stayed unchanged. The `check` action keeps the original selection with either locator. An explicit `--tab` keeps your selection. Multiple, late, and unconfirmed opens never change it. Take a new snapshot before using refs on the new tab.
- The JSON click receipt for a popup reports the source in `action.tabId`, registered tabs in `openedTabIds` and the final CLI selection in `activeTabId`. Check `tab list` for later arrivals. Use `tab switch` to align the CLI selection with Chrome’s foreground tab.
- `tab close` closes the current tab unless you target a name or ID with `--tab`. Closing the current tab selects its successor, or its predecessor at the end of the list. An empty session stays empty until you open a tab or start with a URL.
- Native dialogs default to manual reply. Use `boathook --session qa --tab "$TAB_ID" dialog auto-accept`, `dialog auto-dismiss` or `dialog auto-off` to change how that tab handles future dialogs. Alerts resume with either automatic answer. Accepting gives confirms `true`, submits a prompt’s default value and allows navigation past beforeunload. Dismissing gives confirms `false`, returns `null` from prompts and cancels beforeunload navigation. The policy belongs to the live tab and resets when the tab is rebuilt. Use `dialog status` to check it.
- A built-in page action blocked by an alert, confirm, prompt or beforeunload dialog returns `kind: "waitingForDialog"` with `actionId`, `tabId` and `dialogId` in `data`. The action keeps its place on the tab. Answer in the same terminal with `boathook --json --session qa --tab "$TAB_ID" dialog accept --dialog-id "$DIALOG_ID"` or use `dialog dismiss`. For a prompt, pass the text after `accept`. Without an ID, the answer applies only to the dialog pending on that tab when the command arrives.
- The reply contains the next dialog or the original result. The command that answers the last dialog chooses the output format. Pass `--json` on that reply to receive a structured result even if the action started in text mode. Check `dialog status --action-id "$ACTION_ID"` during the wait and for 60 seconds after completion. This query always returns `kind: "result"`, even when `data.waitingForDialog` is `true`. Only the terminal status is retained. If the built-in action times out, boathook dismisses its pending dialog. Check the page before retrying an action with an unknown outcome.
- A dialog left open by `run-code` stays on its tab when the worker exits, including on timeout or disconnect. A new page action encountering it returns `DIALOG_OPEN` with the tab and dialog IDs. Inspect it with `boathook --session qa --tab "$TAB_ID" dialog status`, then accept or dismiss it on that tab. Answering can resume code already running in the document. The terminated worker stays stopped.

</details>

<details>
<summary>Storage, shutdown, and recovery</summary>

- State lives in `~/.boathook`. Set `BOATHOOK_STATE_DIR` to isolate runs or `BOATHOOK_CHROME_EXECUTABLE` to select a Chrome binary for new sessions.
- `boathook session status qa` shows the active command and elapsed time. `boathook session restart qa` stops and reopens the session. Use `boathook session rename OLD NEW` while stopped, then `boathook session start NEW`.
- `session stop` cancels active commands, allows time for cleanup, and checks that Chrome released the profile. In JSON, `checkpoint` is `saved` for a fresh tab list or `retained` for the last successful save. If a normal stop cannot write the checkpoint, the session stays open for a retry. Unreachable URLs remain available for the next start.
- During a normal stop, page and context plugins release their resources before Chrome closes. If plugin cleanup fails, `session stop` returns `STOP_FAILED`. Once profile release is confirmed, JSON `data` includes `state`, `checkpoint`, and `issues` with the plugin ID, scope and any tab ID. Detailed exceptions stay in `daemon.log`.

</details>

## Find idle sessions

```bash
boathook session list
boathook session status qa
boathook session logs qa --out diagnosis.zip
boathook --json session list --idle 7d
```

`LAST USED` is an ISO 8601 UTC timestamp with milliseconds. Starting a browser and running commands advance the timestamp. Listing sessions or tabs, checking status, and stopping leave it intact. Parallel tabs share one clock. The latest start or finish wins even if the wall clock moves backwards. Commands that fail validation or leave the queue before admission do not count. Plugin inspections such as `plugin headers list` leave the timestamp intact.

Inspections such as `viewport get`, `throttle status`, `frame list`, `intercept list`, `console`, `network requests`, `network request` and `network frames` leave the timestamp unchanged. Clearing records with `--clear` counts as activity.

Use whole minutes (`30m`), hours (`24h`) or days (`7d`) for `--idle` and `--older-than`. A day is always 24 elapsed hours, even across daylight saving changes.

`--idle 7d` lists sessions idle for at least 168 hours. Use `--running` to limit the results to running sessions. Active commands, uncertain states and unknown history are excluded. Unknown history shows as `-` in the terminal and `lastUsedAt: null` in JSON. The query only lists candidates. Recheck before removing a stopped session with `boathook session remove NAME --yes`.

### Edit global settings

Change a single setting directly. For example, try a 45-second command timeout for new sessions and then remove it.

```sh
boathook config global show
boathook config global set commands.timeout=45s
boathook config global get commands.timeout  # 45s
boathook config global unset commands.timeout
```

- `show` lists saved settings. `get` reads one. With `--json`, `data.configured` distinguishes an absent setting from an explicit `false`. For `browser.proxy`, `session.startUrl`, `login`, `environments` and `plugins`, both commands show only whether the setting exists. Use `boathook --session qa config inspect` to check a session's effective settings.
- Use a plain string such as `language=zh-CN`, or JSON such as `browser.headed=false` or `session.maxConcurrentInstances=5`. Replace arrays and objects as a whole. For private values, use stdin to keep them out of shell history, for example `boathook config global set browser.proxy=- < proxy.json`. The file contains only the proxy object.
- `set` and `unset` keep unrelated fields and comments, validate the full document and check the revision automatically. A no-op keeps the revision. On `STORAGE_CONFLICT`, read the latest setting before deciding whether to retry. Existing sessions keep their startup snapshots, including `commands.timeout`.

For a backup or a batch change, export the full document and apply the edited file with the `data.revision` returned by the export. This example runs outside the state directory and assumes revision `7`.

```sh
boathook --json config global export --out ./settings.jsonc
# Edit settings.jsonc and replace 7 with the revision from the export
boathook --json config global apply ./settings.jsonc --if-revision 7
```

- Export preserves the JSONC source and comments. It may contain proxy or plugin credentials. Choose a new file outside the state directory. Keep this private file (`0600`) safe and remove unused copies. An unconfigured store exports `{}` at revision `0`.
- `apply` validates and replaces the entire document. Use `-` in place of the file to read from stdin. If another writer saved first, `STORAGE_CONFLICT` means you need to export to a new file, reconcile your edits and use the new revision. For `STORAGE_BUSY`, check the current state before retrying. Receipts omit the contents.
- The state directory defaults to `~/.boathook`. Set `BOATHOOK_STATE_DIR` to choose another private local directory. A single `boathook.db` contains four tables. `settings` stores global JSONC and a separate cleanup registration. `sessions` stores effective settings, tabs and last activity. `session_runtime` stores launch reservations, process identity, socket paths and private connection tokens. `templates` tracks saved versions and login drafts. Export covers only the global JSONC.
- Each session checks its own write revision. All sessions share short database writes. If the lock wait expires, the write returns `STORAGE_BUSY`. Check session and configuration state before retrying.
- The [release installer](#upgrade-an-installation) imports supported JSON installations into SQLite in place. Regular commands use only the current format.
- If a database is unreadable, keep the directory intact and collect diagnostics with `session logs`. An explicit `session stop` can still stop a verified instance. A `checkpoint: retained` receipt means that the latest tabs were not saved.

```text
~/.boathook/                        # Default state directory
├── boathook.db                     # Private database with four tables
├── backups/                        # Private, created on the first backup
│   ├── legacy.tar                  # Original state before the first JSON import
│   └── previous.db                 # Database before the last successful schema upgrade
├── sessions/                       # Named sessions
│   └── <key>/                      # Directory key derived from the session name
│       ├── profile/                # Chrome profile and sign-in data
│       ├── artifacts/              # Created on the first managed capture or export
│       ├── daemon.log              # Session diagnostics
│       ├── daemon.sock             # Local socket
│       └── daemon-instance.json    # Instance ID and PID for emergency shutdown
├── templates/                      # Login templates
│   └── <version>/                  # Chrome profile for this version
├── locks/                          # Cross-process locks that survive renames and removal
├── plugins/                        # User plugins, created on demand
├── cache/                          # Shared extension code, package cache and cleanup log
└── releases/                       # Installed releases
```

Optional directories appear as needed. If the physical socket path exceeds 100 bytes, only the socket moves to a private `/tmp/boathook-<uid>/` directory. A normal stop removes the socket, `daemon-instance.json` and the matching runtime registration. If the database is unreadable, `session stop` verifies the local process against the instance ID and PID in this file and the session address before signaling it. The file contains no connection token. Renaming a template only updates its database record.

### Output language

English is the default. Run `boathook config global set language=zh-CN` for Simplified Chinese messages and help, or `boathook config global unset language` to switch back. Scripts can continue to use the same flags, JSON fields and error codes.

### Session and template limits

Set limits in the global settings. Each state directory has its own limits. The following example shows the built-in defaults.

```json
{
  "session": { "maxConcurrentInstances": 20 },
  "template": { "maxSavedCount": "unlimited" }
}
```

- `session.maxConcurrentInstances` counts starting, running, and stopping session instances, including temporary sessions for template logins and login checks. `session list` and `session status NAME` show a reserved session as `starting` until it is ready. A stopped session frees its slot and keeps its data. Restarting a live session reuses its slot.
- `template.maxSavedCount` counts saved template names. Updating or renaming a saved template keeps the same count. A draft can be resumed when there is room to save it.
- Each field accepts a positive integer or `"unlimited"`. Omit the field to use its built-in default. Changes apply on the next start or template save. Lowering a limit keeps existing instances and templates.

### Automatic stop and removal

On first install, boathook stops Chrome after **one idle day** and permanently deletes the session after **seven idle days in total**. Both intervals start at `LAST USED`. If your last action finishes at 9 a.m. Monday, Chrome stops at 9 a.m. Tuesday. The session becomes eligible for deletion at 9 a.m. the following Monday. Stopping and checking status leave `LAST USED` unchanged. Starting the browser again resets it.

The release installer and `setup.sh` save the following global settings on a fresh installation. All bots sharing this state directory use the same settings. Reinstalling or upgrading preserves them. If an existing command entry or sessions directory has no global settings, the installer warns and leaves automatic deletion disabled. See [Chrome launch arguments](#chrome-launch-arguments) for browser settings.

```jsonc
{
  "language": "en",
  "browser": {
    // Use [] to keep Chrome's local network access checks enabled.
    "args": ["--disable-features=LocalNetworkAccessChecks"]
  },
  "session": {
    // Both times count from last use. Comment out either rule to disable it.
    // Stop Chrome after one idle day and keep the session data.
    "stopIfIdleFor": "1d",

    // After seven idle days, close Chrome if needed and delete the session.
    "deleteIfIdleFor": "7d"
  }
}
```

- Set either rule to `"unlimited"` to disable it explicitly. Omitting either rule from the global configuration also disables that rule. A session can override an inherited stop interval with `"unlimited"`.
- Use a positive integer followed by `m`, `h` or `d`. The stop interval also accepts seconds, such as `"90s"`. The rules can expire in any order. With a `7d` stop interval and a `1d` deletion interval, boathook closes Chrome and deletes the session after one idle day. If both expire together, the session is also deleted.
- Regular sessions read `session.stopIfIdleFor` at startup and restart. You can set it in the [session configuration](#session-configuration-and-plugins). In-flight work finishes before an idle stop. Only the global configuration can enable deletion.
- Preview idle sessions with `boathook session list --idle 7d`. Deletion permanently removes the session profile, tab records and session artifacts. Login templates and drafts are preserved.

A running session tracks activity in memory. At a clean stop, boathook closes Chrome, writes the last activity time to the corresponding row in `boathook.db` and releases the session. Reopening the browser invalidates the previous record before Chrome starts. Replacing the profile with `session reseed` starts a new idle interval. Renaming the session preserves its timestamp.

**Interrupted sessions.** If the daemon can finish cleanup after an error, it records the exit time. After a forced termination, power loss or failed write, activity can show as unknown. With automatic deletion enabled, the cleanup worker starts a full idle interval the first time it confirms that the daemon and Chrome have exited and no restart is in progress. It saves this time once in `boathook.db`. The worker ignores log timestamps. With a 7-day rule, the session is eligible for deletion seven days after that first confirmation.

With automatic removal enabled, starting, restarting or reseeding a regular session starts one shared cleanup process per state directory. After a reboot, use `session start` or `session restart` to resume checks. An upgrade waits for the current scan to finish before handing cleanup to the new version. The worker sleeps for up to a minute between scans. At expiry, it requests a clean stop from an idle browser and rechecks the policy, saved activity time and profile ownership before deletion. Active operations, cleanup in progress and uncertain ownership prevent removal.

If configuration parsing or reading fails, the worker pauses deletion and retries every minute. It resumes after the configuration is readable again, and exits when removal is disabled or there is no work left. See `cache/retention.log` in the state directory.

**Logs.** Each session's `daemon.log` and the shared `cache/retention.log` rotate at 10 MiB and retain three previous files (`.1` to `.3`, newest first). A burst of writes can exceed the threshold between checks. Reopening a log counts existing bytes. Removing a session deletes its log history and leaves the shared cleanup log intact. Screenshot, trace and video retention settings are independent.

**Offline diagnostics.** Run `boathook session logs qa --out diagnosis.zip` to export retained events by the original session name, even if the daemon has exited or `boathook.db` is damaged. Choose a new file. Only the current user can read and write it.

- In `events.jsonl`, group events by `instanceId` for each start and by `traceId` for queueing, execution, response and timeout cleanup. Look for versions at startup, Chrome disconnects, stop reasons and watchdog timeouts. A missing exit record leaves the cause of a crash unknown.
- `summary.json` counts exported events, omitted lines, skipped files and truncated files. The export reads up to the last 10 MiB per log file. Rotation, log levels or a power failure can leave gaps. If no recognized events remain, the command returns `NO_SESSION_LOGS`.
- The archive includes only predefined fields. It omits raw text, arguments, scripts, URLs, settings, profiles and the shared cleanup log. Plugin commands appear as `plugin`. Review command names, timestamps and versions before sharing.

`session list` keeps other sessions visible when a record cannot be verified. Such entries show `unknown` with `SESSION_RECORD_UNREADABLE` in JSON. If the name is unavailable, the directory ID following `@` is for identification only. Tab checkpoints live in `boathook.db`. An invalid checkpoint blocks startup and stays intact. No automatic backup or reset occurs. Preserve the current state and restore from a trusted backup.

## Reuse a login

Replace the URL with your sign-in page. Complete sign-in in the template draft and verify the account before saving it.

```bash
boathook template login work \
  --url https://staging.example.com/
boathook --draft work snapshot
# After signing in
boathook template save work
boathook session start regression --template work
```

A new session copies the template once. Saving a new version leaves existing sessions alone. Treat saved profiles as credentials. If the profile directory is missing, boathook refuses to reopen the session. Restore the original directory or explicitly reseed the session from a trusted template.

If removing a template reports `TEMPLATE_CLEANUP_PENDING`, login data may remain on disk. Fix directory permissions and retry `boathook template remove NAME --yes` to finish cleanup. The name stays reserved until cleanup completes. You can still save templates under other names.

If you already have a Playwright storage state file or a file from `auth-state save`, pass it directly to `--from`. The same option accepts a Chrome user data directory copy containing `Default/`.

```bash
boathook template save work --from ./auth.json --url https://staging.example.com/
boathook session start regression --template work
```

The template stores its own private copy of cookies and localStorage. A new session applies them before its first navigation. You can remove the source file after saving. Reopening a session keeps its own changes. Use `--replace` to update a saved template. With a configured `login.check`, only a successful check publishes the new version (`ready`). Otherwise its state is `unchecked`. Invalid input or a failed check leaves the previous version intact.

Use `boathook template login work` to resume a draft, or add `--url` to sign in to another site and save again. The first URL stays the default. Rename a saved template with `boathook template rename OLD NEW`.

## Combine page checks

Open a page in the running `qa` session, check its heading and take a screenshot. Use `&&` to stop on the first failed command.

```bash
boathook --session qa goto https://docs.github.com && \
  boathook --session qa assert visible h1 && \
  boathook --session qa screenshot take
```

Each command has its own queue entry and timeout. Other clients can issue commands between calls. Use `run-code` for multiple browser actions in one invocation. Let the calling script or CI coordinate sessions, handle exit codes and collect `--json` replies.

The [GitHub Action](.github/actions/boathook/action.yml) accepts `args` as a JSON array and `config` as a session JSON string.

`form --data` resolves and checks all fields before the first edit. If the page changes during input, the command can fail after earlier edits have taken effect. Check the page before retrying.

### Check accessibility and save screenshots

```bash
boathook --session qa a11y audit main --standard wcag2aa
boathook --json --session qa --tab checkout a11y audit
boathook --session qa screenshot take
boathook --session qa screenshot list
```

The audit runs axe-core on the selected tab and same-origin iframes. Cross-origin iframes and other tabs are not checked. JSON reports `coverage.crossOriginFrames` as `not-checked`, and text output includes the same limitation. WCAG standards include the lower conformance levels of that version. JSON returns `violations` and `incomplete` separately, with rule details, affected `nodes`, selectors in `target`, HTML and explanations; `summary.incomplete` counts rules requiring manual review. Text output also marks those rules for review. These are automated checks, not proof of WCAG conformance or keyboard usability.

### Copy, paste, and upload files

```bash
boathook --session qa clipboard write 'Sample text'
boathook --json --session qa clipboard read --text
boathook --session qa --tab checkout clipboard copy
boathook --session qa --tab checkout clipboard paste
boathook --session qa --tab checkout upload '#files' first.txt 'second document.txt'
```

The clipboard defaults to memory in the named session. Tabs in that session share it. Its contents expire on session stop. `clipboard read` reports text metadata. Add `--text` to return the contents. Copy uses the selected document's text selection. Paste dispatches a synthetic plain-text paste event to its focused editor. The browser inserts the text if the page leaves the default action available. A canceled event leaves insertion to the page's handler.

Add `--system --origin https://example.com` to use the Chrome system clipboard for that origin. Access requires a matching selected document and the corresponding clipboard permission already granted by Chrome. Clipboard read or write failures return an error.

Upload accepts a selector or a current snapshot ref. The file input must support multiple files when you pass more than one. Relative paths resolve from the directory where you invoke the CLI. Files are passed in the supplied order.

### Run Playwright code on the selected tab

Use `eval` to read the selected document, including an iframe. `run-code` uses the Playwright Page for the entire tab. Pass one quoted JavaScript expression, a block of statements with an explicit return, or a function that receives the page.

```bash
boathook --session qa eval 'document.title'
boathook --session qa run-code 'async page => await page.title()'
boathook --session qa run-code 'await page.title()'
```

For a JS or TS project module, use `--filename` and a default export. Save this example as `links.ts`.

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

Modules can import project dependencies. Their exported function receives `{ page, context, input, args, signal }`. Inline code has the same five variables in scope. Choose either inline code or `--filename`. File paths resolve from the caller’s working directory. Pass JSON with `--input-json JSON`, `--input FILE` or `--input -` for stdin. Words after `--` reach `args` unchanged. Forward `signal` to cancellable operations for graceful session shutdown.

Each `run-code` invocation uses a fresh Bun worker. Await any callbacks you need before returning. Globals, listeners and route handlers in the worker end with the invocation. When the worker exits, boathook aborts HTTP requests still waiting for a decision from its route handlers. Requests already released to the network can still complete. A command deadline may interrupt the worker before `finally` runs. Set a shorter Playwright timeout on individual actions if you want to catch `TimeoutError` in your script.

## Send several commands to one session

Use `batch` to keep the CLI process open between commands. Send one JSON array of argument strings per line, without the executable name. With `--json` each line returns the usual JSON result, so a client can read the snapshot and send a second line using one of its refs.

```bash
boathook --json --session qa --timeout 5000 batch <<'END'
["title"]
["--timeout","10000","snapshot","-i"]
END
```

Choose `--session NAME`, `BOATHOOK_SESSION` or `--draft NAME` and the output format once. Put `--tab`, `--snapshot-id`, `--input-hold`, `--step` and `--observe` before the command on the relevant line. The outer `--timeout` applies separately to each command unless the line overrides it. Without either value the standard command deadlines apply.

Use UTF-8, up to 1 MiB per line. A final line can end at EOF. Empty input, blank lines and invalid arrays fail. Send browser commands and enabled plugin actions only. Local management, help, nested batches, `eval --stdin` and `run-code --input -` are unavailable. Pass inline values or use `--input FILE` for script data.

Read stdout as you send input. The CLI finishes writing each receipt before submitting the next line on `ok: true`. An `ok: false` receipt stops the batch with the same exit code as the standalone command. Each line queues and selects its tab independently. Other clients can act between lines. Earlier changes remain in effect. After a disconnect or timeout, verify the page or server state before considering another write. Never replay the whole batch blindly.

A second client can run `tab switch` between a `focus` line and a `press` line, or change focus on the same tab. Pinning a tab ID protects the page selection only. If both operations need to run together, target the editor in one script.

For example, if a script closes A, a queued `press` on the next line can run on the new current tab B even when observation failed. To target only A, pass its original ID with `--tab` on every line. If the next write depends on a snapshot, focus or a dialog answer, read the receipt and verify the target before sending that line.

## Read JSON results

Put global options before the command. Use `boathook --json --llms-full` to discover commands, `boathook --json help intercept add` to inspect a single action, and `boathook --json --session qa --llms-full` to include plugins enabled in that session. The catalog lists global options under `data.globals` and action options under each entry’s `flags` or schema. A plugin can define its own options after the action.

```bash
boathook --json --session qa click '#save'
```

```json
{"ok":true,"kind":"result","command":"click","session":"qa","data":{"clicked":true,"target":"#save","button":"left","clickCount":1}}
```

This confirms that the click ran. Check the relevant request or the saved state separately.

Every standalone JSON receipt and every `batch` row includes `command`, `ok` and `kind`. `ok` indicates whether this call delivered everything required at this stage. `true` corresponds to exit code 0 for a standalone call. `false` comes with a nonzero exit code and a top-level `error`. Use the top-level `kind` to interpret `data`.

| `kind` | How to read the receipt |
| --- | --- |
| `result` | Read the command’s own result. Scripts and plugins can return `false`, `null`, `{ "ok": false }` or fields such as `action` as data. `a11y audit` succeeds when it produces a report. Check its findings and coverage separately. An explicit assertion that fails sets `ok` to `false`. |
| `action` | Check `data.action.status`. On completion, `data.result` holds the original value. Optional observation failure alone leaves `ok` unchanged. If required cleanup fails after the action completes, `ok` is `false` and the receipt keeps `completed` and the result. |
| `waitingForDialog` | `ok: true` confirms the handoff. The original action is still waiting. Answer with `data.tabId` and `data.dialogId` and track the action with `data.actionId`. |

For strings returned by `eval` or `run-code`, read `data.text` in a `result` receipt and `data.result` in an `action` receipt. An empty string is a valid value.

Screenshots, videos, traces and plugin files appear in `attachments` with `name`, `path` and `contentType`, including on failure when available.

When updating scripts from v9.5.0, check the following fields.

- Match the entire `command` on success and failure, such as `intercept add`, `network request` or `plugin timing timing`. It excludes operands. Help returns `command: "help"` and lists the requested paths in `data.commands`. If only a group is known, the error names that group. An unknown root or an invalid global invocation uses `boathook`.
- Replace checks against translated `data.text` confirmations with result fields. For example, read `data.action`, `data.pattern` and `data.status` for a fixed HTTP response, `data.filled` for a form, `data.recording` for recording status and `data.path` for a saved PDF or trace. Use `data.path` and `attachments` for screenshots and videos. `ci init` reports `path` and `requiredVariables`. These three commands omit duplicate display text.
- Read `title`, `url`, `html` and `text` from the matching keys in `data`. Both HTML modes use `data.html`. HTML and rendered text, including the `find` text action, set `data.truncated` when the content exceeds 50,000 UTF-16 code units. A cut never splits a surrogate pair. Scripts and plugins can return their own values.
- On `ok: false`, branch on `error.code` and the process exit status. A failed assertion can also return `data`. Read `data.failCount` for `vrt check`. For `assert`, read `passed`, `expected` and `actual`. A mismatch has `error.details.reason = "MISMATCH"`. If the read failed, `actual` is `null` and the reason identifies the error. Page text checks report the search string in `text` and compare booleans. Element text checks compare all the text and only truncate the reported `actual`.
- For `api-assert`, read `kind`, `passed`, `expected` and `actual` in `data.assertions[]`. `error.details.failedAssertions` lists zero-based indexes. Timing uses milliseconds and size uses bytes. A missing header gives `null`, an empty one gives `""`. Body substring tests compare booleans. An unreadable body gives `actual: null` and `reason: "BODY_UNAVAILABLE"`. Schema checks include up to three issues with codes and path segments, plus `issueCount` and `truncated` for a parsed body.
- Use `seo` check IDs (`category` and `name`), `a11y audit` rule IDs and the `benchmark` target fields (`metric`, `operator`, `thresholdMs`, `exclude`) in either language. SEO heading previews indicate clipping with `truncated`. For a pending template, `draft.resume` uses the same command syntax in both languages. If `template save` succeeds but cleanup fails, `data.warnings[]` identifies the `loginSession` and the code `LOGIN_CLEANUP_FAILED`. Inspect that session before taking further action.

Local, browser and plugin commands share one option syntax. Use the long name shown in help, such as `--http-only`, or its field name `--httpOnly`. Boolean options accept `--interactive`, `--interactive=true`, `--interactive=false` and `--no-interactive`. An explicitly declared `--no-` option takes precedence. Only list options can repeat, even across aliases. On commands that accept `--`, everything after it is literal data.

## Session configuration and plugins

Plugins are optional. Use [headers](packages/headers/README.md) to set a request header for one session. Without a host filter it applies to all hosts in that session.

`plugin list` shows installed packages. Select a session to list its enabled plugins. `plugin install` accepts a package name, a local directory or a `.tgz` archive. Registry installs use npm settings from `.npmrc`, including scoped registries and authentication. Lifecycle scripts are disabled. Enabling or disabling a plugin requires a session. `--observe` and `--input-hold` apply only to supported built-in page actions.

```bash
boathook plugin install @boathook/headers
boathook session start preview --plugin headers
boathook --session preview \
  plugin headers set x-debug-mode preview
boathook --session preview \
  plugin headers list
```

For private packages, map the scope to your registry in `~/.npmrc` or the project's `.npmrc`. Keep the token in an environment variable and scope it to the registry host and path.

```ini
@acme:registry=https://registry.example.com/npm/
//registry.example.com/npm/:_authToken=${NPM_TOKEN}
```

With `NPM_TOKEN` set, run `boathook plugin install @acme/my-plugin@latest` to install or update the plugin. Other scopes keep their own registry settings.

Select plugins with `--plugin ID` or `--config path.json`. Use `plugin enable ID` or `plugin disable ID` with `--session NAME` to change a running session. Plugin configuration changes persist. [Plugin SDK](packages/plugin-sdk/README.md) · [Run the timing example](#run-the-timing-example)

### Run the timing example

With the checkout's dependencies installed and Chrome available, run these commands from the repository root. The second build bundles the [example](examples/plugin-example.ts) and its SDK dependencies into a standalone JavaScript entry for the compiled CLI.

```bash
bun run build
bun build examples/plugin-example.ts --target=bun --outfile=dist/timing-plugin.mjs

printf '%s\n' '{"plugins":[{"id":"timing","entry":"./dist/timing-plugin.mjs"}]}' |
  ./dist/boathook session start timing-demo --url https://example.com/ --config -
./dist/boathook --json --session timing-demo plugin timing timing
./dist/boathook session stop timing-demo
```

The command returns the page URL, navigation timings in milliseconds, and transfer size in bytes.

### Inheritance and replacement

Set defaults for all sessions in the [global settings](#edit-global-settings). `language`, `session.maxConcurrentInstances`, `session.deleteIfIdleFor`, and `template.maxSavedCount` are global only. Language takes effect on the next command, deletion on the next cleanup pass, and limits on the next start or template save. Sessions can override the other settings.

```bash
# Stop after 90 idle seconds and inherit all other settings
printf '%s\n' '{"session":{"stopIfIdleFor":"90s"}}' | boathook session start qa --config -
boathook session restart qa                     # Keep the 90-second interval
printf '%s\n' '{}' | boathook session restart qa --config -  # Clear all overrides
boathook --json --session qa config inspect
```

A session file uses the same nested keys as the global configuration. For example, save this as `qa.json` and run `boathook session start qa --config qa.json`.

```json
{
  "browser": { "headed": false, "args": [] },
  "session": { "startUrl": "https://example.com", "stopIfIdleFor": "90s" },
  "commands": { "timeout": "25s" },
  "artifacts": { "retention": { "screenshots": "1d" } }
}
```

- **With `--config`**, `start` and `restart` replace all session overrides with the strict JSON in the given file or on stdin (`-`). Omitted fields inherit current global values, then built-in defaults. The session keeps its profile and saved tabs. Run `boathook config validate qa.json` to check the same input first.
- **Without `--config`**, reopening keeps explicit overrides, even if they matched the previous global values. Inherited stop intervals and plugins follow the latest global configuration. Chrome arguments, proxy, entry URL, window mode, login check and command settings retain their startup snapshot, including unset values. On the first reopen after a snapshot field is introduced, it takes the current global value or its built-in default and saves the result for subsequent starts.
- **Plugins inherit by ID.** Omit `plugins` to inherit the global list. Use `"plugins": []` to opt out of all current and future global plugins. Use `{"id":"headers","enabled":false}` to disable just that plugin. A session entry replaces the entire plugin declaration, including `options`. Enabling, disabling or editing a plugin pins only that ID. When enabling or disabling a plugin restarts a running session, other inherited plugins and the idle interval refresh just as on a normal reopen. Include the full host scope when overriding `headers`.

Relative plugin entries and login scripts resolve from the state directory for global settings and from the working directory for session input. `--url` and `--headed` or `--headless` take precedence over `session.startUrl` and `browser.headed`. The fallback command timeout is 25 seconds. Use a positive integer with `ms`, `s`, `m`, `h` or `d` in `commands.timeout`. The CLI's `--timeout` still takes milliseconds for one invocation.

Each key under `artifacts.retention` inherits independently. If a category has no interval, both cleanup and `config inspect` use `artifacts.retention.default`. The example changes screenshot retention to one day and keeps global `videos`, `traces` and `default` settings. Arrays, `browser.proxy`, `login` and `environments` each replace a whole value.

On successful startup, boathook saves the effective session settings in `boathook.db`, including built-in defaults and the resolved retention interval for each artifact type. The daemon, `session status` and `config inspect` use this same snapshot. A stopped session keeps its values until it reopens. Global-only settings come from the `settings` table. The `sessions.config` JSON stores each value in its own configuration field. `overrides.fields` lists explicit overrides and `overrides.plugins` records individual plugin IDs or `"all"`.

`config inspect` mirrors the setting paths under `settings`. Check `policy` for `global` (global only), `follow` (refresh on reopen unless overridden) or `snapshot` (reuse on reopen). For example, `settings.session.stopIfIdleFor.overridden` tells you whether the session pins the interval. Sensitive settings show only whether they are configured. Use `--plugin ID` to inspect one plugin's options. The overview checks that session settings and the running plugin list share one revision. If they still differ after one reread, retry the command (`SESSION_BUSY`).

### Service Workers

Set `browser.serviceWorkers` to `"block"` in global or session configuration to prevent pages from registering new Service Workers. The default `"allow"` permits registration. The policy applies when boathook creates the browser context on start or restart.

```bash
printf '%s\n' '{"browser":{"serviceWorkers":"block"}}' |
  boathook session start qa-sw --config -
```

A previously registered Service Worker in a reused profile can still serve requests.

### Chrome launch arguments

If the temporary directory path leaves too little room for Chrome’s `SingletonSocket`, boathook sets `TMPDIR=/tmp` on Linux or `MAC_CHROMIUM_TMPDIR=/tmp` on macOS for the Chrome child process only. Sessions and the Trace Viewer use this check. Your shell environment and saved profiles stay unchanged.

The `browser.args` field in the [global configuration](#automatic-stop-and-removal) sets the default launch arguments for new sessions.
To keep Chrome’s local network checks enabled, set `browser.args` to `[]` for future sessions, or override it for one new session.

```bash
cat > plain.json <<'JSON'
{"browser":{"args":[]}}
JSON
boathook session start plain --config ./plain.json
```

<details>
<summary>Override flags or refresh a saved configuration</summary>

A session’s array replaces the local array. Omit the field to inherit local defaults. All browsers in the session use the saved settings. To reread defaults, use `boathook session restart NAME --config path.json` with the full session JSON, including plugins, and omit `browser.args`.

```bash
boathook config validate ./plain.json
boathook config validate - < ./plain.json
printf '%s\n' '{"browser":{"args":["--lang=en-US"]}}' |
  boathook session start custom --config -
```

Use one trusted `--flag` or `--flag=value` per entry. boathook passes them to Patchright in order. Chrome handles repeated switches, so `--disable-features` can override upstream defaults. Keep secrets out of flags. They appear in process arguments and session files. boathook manages the profile, debugging connection, instance identity, headless mode, user agent, and proxy.

</details>

## Upgrade an installation

On macOS (Apple Silicon or Intel) and Linux x86-64, run `boathook upgrade --check`, then `boathook upgrade`. The CLI selects the release for the current platform and keeps your state directory. A version check alone does not validate your saved data.

After confirmation, the installer stops all sessions it identifies as running. It skips sessions listed as `unknown` and leaves their files in place. A system-managed home directory symlink can use the default `~/.boathook/` without a separate launcher.

**Upgrading an existing SQLite database**

Keep using `boathook upgrade` with the standard release. The schema version in `boathook.db` is independent of the CLI version. Releases with the same schema skip migration and backup. If you skip releases, the installer rehearses every pending step on a private copy before asking to stop sessions. `bash install.sh --dry-run` performs the preflight only.

If the installer reports an unfinished launch, check the named session with the old release. Let an active launch finish. After an interrupted launch, start and stop that session normally before retrying. Restore any missing session profile or saved template before upgrading. The installer leaves running sessions alone when these checks fail.

After shutdown, the installer checks the final state, saves a private snapshot and applies all missing steps in one SQLite transaction. It checks the schema, integrity and foreign keys before switching commands. Only after the commit and a successful read from the upgraded database does it replace `backups/previous.db`. A jump across multiple versions saves just the starting database. Save a separate copy before upgrading if you need to keep an older snapshot.

The `backups/` directory has mode `0700` and its files have mode `0600`. The database can contain unencrypted secrets. Chrome profiles and plugin files stay in place. Reopen stopped sessions with `boathook session start NAME`.

When idle deletion is enabled and sessions exist, the installer confirms the new cleanup process after the switch. If it cannot confirm startup after one retry, the upgrade stays in place. Check `cache/retention.log` and start a session to retry cleanup.

The installer refuses unknown schemas and downgrades. Failed migrations roll back before commit. If interrupted, keep both releases, everything under `backups/` (including any `.pending-v<N>.db`) and the `.boathook-<version>.previous` link next to the command. Rerun the same release’s installer. It verifies a pending snapshot before reusing it. If the database already committed, it finishes the backup without stopping sessions again. A power loss can interrupt the database and filesystem changes at different points.

**First SQLite upgrade from 9.5.0, 9.6.0 or 9.7.0**

- On Linux x86-64, run `boathook upgrade`. The old Mac binaries report `UPGRADE_UNSUPPORTED_PLATFORM`. Rerun the [Quick start](#quick-start) installation command once on macOS. Subsequent upgrades use `boathook upgrade` on both platforms.
- Keep the original command entry and state directory on the same machine under the same OS account. Use the standard archive without bundled plugins. The verified archive includes the installer-only importer. No separate Bun installation or migration command is needed.
- Save unfinished page edits, finish or cancel pending template logins, and pause other callers. Review the counts of sessions, saved tabs, templates and installed plugins. After confirmation, the previous CLI saves and stops running sessions. The installer checks the staged database and the private backup before replacing any data or switching the entry. Declining leaves running sessions alone.
- Your existing `~/.boathook/` keeps its path. The import preserves the global JSONC source, session settings and overrides, tab IDs, names, order, URLs and active selection. Chrome profiles and all package slots in `plugins/` stay in place. Saved template profiles move under their version IDs. Reopen with `boathook session start NAME` and check `boathook --session NAME tab list`, `boathook template list`, `boathook plugin list` and `boathook --session NAME plugin list`.
- If the installer lists a template session without a saved tab checkpoint, for example after `session reseed`, it will open its configured start page or `about:blank`. A saved empty tab list stays empty.

**JSON import backup and recovery**

Allow room for a copy of your settings, profiles, sessions, templates and plugins. The installer archives the original data and the old command link in `~/.boathook/backups/legacy.tar`. This archive contains unencrypted credentials. Later database upgrades and idle cleanup leave it untouched. Store it securely or remove it after checking the import.

The importer skips unknown sessions and directories without a session record. Their original files remain on disk and in `backups/legacy.tar`. A conflicting backup or mixed storage formats block the switch. On ordinary activation errors the installer attempts to restore the original data and link. Reopen stopped sessions manually. The file moves cannot guarantee atomic recovery after power loss. If the installer reports a leftover `.json-upgrade`, pause other callers, preserve that directory, the backup and the old release, and check which version and state the command entry points to before retrying.

<details>
<summary>Archives, preflight checks, and unattended upgrades</summary>

- In an extracted release, run `bash install.sh --dry-run` to check the archive, saved tabs and plugin entries before installing Chrome. Use `bash install.sh` to install. Reinstalling the same version reuses existing files.
- `boathook --json upgrade --check` reports installed and available versions. Use `--repo OWNER/REPO` to change the release source or `--archive PATH` for a local release matching your platform.
- Pass `--yes` to the installer or `boathook upgrade` only when you approve stopping all sessions and any required backup and migration.

</details>

## Development

Use the Bun version in [`.bun-version`](.bun-version). The build uses Bun's experimental native AOT compiler and allows loading scripts and plugins from disk. For a source install, run `bash setup.sh`. Set `BOATHOOK_CHROME_EXECUTABLE` first to use an existing Chrome installation.

<details>
<summary>Build, test, and check the session model</summary>

### Verify a checkout

```bash
bun install --frozen-lockfile
bun run check
bun test
bun run build
./dist/boathook --json doctor
bun run test:integration
bun run test:network
```

`bun run test:integration` runs all suites in isolated processes, with at most two running at once. Pass suite names to run just those suites with the same limit, for example `bun run test:integration lifecycle config`. See the [suite list](scripts/smoke/suites.ts) and [CI matrix](.github/workflows/ci.yml) to reproduce a shard.

The last two commands use Chrome, isolated profiles, and local servers. The network suite also needs OpenSSL.

With Java and TLC, run the [bounded model](test/model/SessionControl.tla) for tab selection, ordering, and cleanup. To reproduce the [CI build](.github/workflows/ci.yml), use the pinned TLA+ Tools revision and Apache Ant. The upstream v1.8.0 download changes over time. The `parallel` scenario shows concurrent browser calls on two tabs. The `observe` scenario checks that a follow-up read uses an idle tab. The `unsafe-read` fault demonstrates the conflict when that check is removed.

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

`config` checks [concurrent reads](test/model/ConfigRead.tla) and [restart rules](test/model/ConfigRestart.tla). Four faulty variants must produce counterexamples for mixed revisions, stale inheritance, merged overrides and lost snapshots.

The [invocation model](test/model/Invocation.tla) follows one command and the next owner of the same tab. It checks cancellation during startup, queued script messages, delayed callbacks, plugin notifications and dialog ownership. Only the host must keep making progress. A browser reply or callback may never arrive. Run `late-effect` to see an earlier browser action take effect after the next command starts. The old command cannot send another action or release the new owner's reservation.

The `holds-stall` and `action-stall` checks reproduce a driver that never acknowledges an input when the local timeout is removed. The [input hold model](test/model/InputHolds.tla) keeps a tab blocked if the driver cannot confirm cleanup. `reuse-fenced` catches an attempt to reuse it. `other-tab` shows that another tab can still run. CI runs the full suite on Linux, including the expected counterexamples. These checks cover the bounded scenarios and assumptions in each model.

The [bounded drain model](test/model/BoundedDrain.tla) lets an ordinary browser or plugin call go unanswered. In `drain` the command must give up its local wait and release its reservation while keeping the tabs and session open. The `tab-close` and `session-close` counterexamples violate `PreserveBrowser`. The `unbounded` counterexample waits indefinitely and violates `Resolved`. The model treats deadlines as events. Compiled CLI tests exercise the real timers.

Run `sh test/model/check.sh hold-barrier` to check that a held key cannot strand its own release behind an exclusive request. `hold-barrier-late` delays checking the hold until the session is idle. `hold-barrier-early` rejects an exclusive request even when an earlier release can finish first. Both variants must produce counterexamples.

Run `sh test/model/check.sh barrier` to put a session command between a stalled tab and a read on another tab. The read must start while both tabs stay open. Removing the local limit on the page call, its cleanup or the session's wait for page preparation produces a `PeerRuns` counterexample in `barrier-call`, `barrier-cleanup` or `barrier-session` respectively.

The [configuration transaction model](test/model/ConfigTransaction.tla) allows the plugin or storage to stay silent indefinitely. Run `sh test/model/check.sh transaction` to check that waiting callers get a decision after cancellation and that browser work can start only with confirmed settings. `transaction-queue`, `transaction-late` and `transaction-release` reproduce lost replies for queued or new work and premature admission.

The [page action model](test/model/PageAction.tla) checks admission, dialog replies, held input, focus recovery and observation completion. The `drop` fault deliberately releases a cancelled drag so TLC must produce an unintended drop. The `unsafe-resume` fault allows new input after failed cleanup. `returned` simulates overlooking an input failure returned as a response.

The [viewport model](test/model/ViewportDrain.tla) checks whether another tab can start during a blocked display change and whether the original reservation is released without a renderer reply. Run `sh test/model/check.sh viewport-legacy` to reproduce the former stall. The `viewport-exclusive`, `viewport-write` and `viewport-rollback` cases isolate each fault. [The browser smoke test](scripts/smoke/sessions.ts) holds the renderer during a real viewport change.

</details>

### Architecture

The [scheduler](packages/core/src/daemon/scheduler.ts) reserves access and waits for settlement. The [supervisor](packages/core/src/daemon/supervisor.ts) reports command progress and the earliest active deadline. [Operations](packages/core/src/runtime/operation.ts) own child work and cancellation. A resource owner can register an interrupt for the duration of a use and revoke it when that use ends. The [stream tests](test/operation.test.ts) exercise the same protocol without a browser.

The [software map](docs/model.c4) and its [views](docs/views.c4) trace a command from the CLI to a tab, including session storage and plugin lifecycles. Update and preview the model before changing component boundaries, ownership, or dependencies.

Open the `actionEvents` view to follow a confirmed action into the command receipt, diagnostics and recording. The [daemon](packages/core/src/daemon/execute.ts) registers consumers at startup. Additional `actionSinks` receive the command name, trace ID and timing. The [recorder](packages/core/src/commands/video.ts) binds the label to the current recording when the target is known.

```bash
bun x --bun likec4@1.61.1 validate --max-warnings 0 .
bun x --bun likec4@1.61.1 start .
```

### Release versioning

Each PR runs all four platforms, including unit, fuzz, session and network tests, the Linux model checks and both benchmark suites. On `main`, [CI](.github/workflows/ci.yml) can reuse the matrix and benchmarks independently for a same-repository merge. The latest PR run must have passed within the 24 hours before merge, with the expected steps and the same tested tree and ordered parents. Missing evidence, squash merges and changes to `.github/`, `.bun-version` or `bun.lock` trigger fresh checks. The workflow summary links the matching runs.

Releases always build, install and smoke-test the three platform archives. A read-only job checks the published tag and downloads the public archives, checksums and both npm tarballs to verify their digests. Retry that job independently if registry propagation is delayed.

After CI passes on `main`, the [release workflow](.github/workflows/release.yml) applies the largest Conventional Commits bump since the last release to the CLI and both npm packages. `fix` bumps patch, `feat` bumps minor, and `!` or a `BREAKING CHANGE:` footer bumps major, including from `0.x`. Maintenance-only changes skip release unless marked breaking. Preserve the type and breaking markers when squashing.

## License

boathook is distributed under the [MIT License](LICENSE).
The bundled FFmpeg is a separate program distributed under GPL-2.0-or-later. Its licenses and a link to its exact sources and build script are included under `licenses/ffmpeg/`. The source archive is a separate asset in the same [GitHub release](https://github.com/Mobiwuhu/boathook/releases).
