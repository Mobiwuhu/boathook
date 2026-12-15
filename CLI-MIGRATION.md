# CLI cleanup and migration plan

This is a breaking change. Update scripts, flow steps, CI jobs and installed shell completions together. Run the new CLI against a stopped session before resuming automation. Keep a copy of deployment scripts until the smoke checks pass.

## Order and acceptance criteria

1. Freeze the previous command inventory from a clean state directory using `--json --llms-full`. Review each path below, including grouped actions and the bundled headers plugin. Keep short page verbs and give managed resources one noun followed by an action.
2. Move callers, examples, completions and machine discovery together. Use `help PATH` or `PATH --help` for the same path. Unknown paths, misplaced targets and excess cleanup operands must fail before any write. Install and removal help must have no side effects.
3. Separate management from execution. Pass a positional name to session management. Use `--session NAME` or BOATHOOK_SESSION for browser work. Select an unsaved login with `--draft NAME` and clone a saved template with `session start NAME --template NAME`. Reject repeated selectors. Use `--tab NAME` or `--tab ID` before the command. Indexes in tab lists are display positions. Use `goto URL` explicitly.
4. Use global `--json` before the command. Remove `--format json` and the local monitor output flag. Standardize output destinations on `--out PATH`. File cleanup uses `--older-than 7d --dry-run` and file modification times. Always review candidates before removing files.
5. Add the session clock only after settling the command paths. Verify overlap across tabs, equal timestamps, backwards wall-clock jumps, read-only inspection, stop/start, unknown history and a fixed cutoff per inventory. No session or external workspace is deleted by the idle query.
6. Rebuild the binary. Run lint, unit tests, CLI integration, network tests and a production read-only page smoke check. Inspect the generated command inventory and compare the published examples against the executable. Require normal repository CI before release.

## Command inventory

The 104 rows cover the former built-in inventory. Braces enumerate the actions to check individually. Keep the arguments for unchanged rows. For each replacement, remove the old spelling and check both help and execution at the new path.

| Previous path | Current path | Contract to check |
| --- | --- | --- |
| `a11y` | `a11y` | Run accessibility audit (axe-core). |
| `api-assert` | `api-assert` | Assert on API request/response from the browser. |
| `assert` | `assert` | Assert a condition (PASS/FAIL). |
| `assert-ai` | `assert-ai` | AI-powered visual assertion using a vision model. |
| `attr` | `attr` | Read element attributes by ref. |
| `auth-state {save,load}` | `auth-state {save,load}` | Save or load auth state. |
| `back` | `back` | Navigate back in history. |
| `benchmark` | `benchmark` | Measure command latency. |
| `ci-init` | `ci init` | Keep --force explicit. |
| `click` | `click` | Click an element by ref, accessible name, or selector. |
| `completions` | `completions` | Check bash, zsh and fish suggestions against the selected action. |
| `compliance` | `compliance` | Run cookie consent and privacy compliance audit. |
| `config inspect` | `config inspect` | Read the selected session, including a stopped session. Preserve plugin filters. |
| `config validate` | `config validate` | Reject invalid configuration before startup. Support standard input. |
| `console` | `console` | Show console messages. |
| `cookies` | `cookies` | Inspect browser cookies. |
| `crawl` | `crawl` | Replace --output with --out. |
| `design-audit` | `design-audit` | Compare page styles against design tokens. |
| `dev {start,stop,status}` | `dev {start,stop,status}` | Remove the ignored --flow option. Verify server lifecycle. |
| `devices {list,search,info}` | `devices {list,search,info}` | List and search device profiles. |
| `dialog {accept,dismiss,status,auto-accept,auto-dismiss,auto-off}` | `dialog {accept,dismiss,status,auto-accept,auto-dismiss,auto-off}` | Handle browser dialogs (alert, confirm, prompt). |
| `diff` | `diff` | Visual diff between two deployments. |
| `do` | `do` | Natural language browser automation via LLM. |
| `doc-capture` | `doc-capture` | Replace --output with --out. |
| `doctor` | `doctor` | Run a disposable browser and clean up the probe. |
| `download {wait}` | `download {wait}` | Replace --save-to with --out. |
| `element-count` | `element-count` | Count elements matching a selector. |
| `eval` | `eval` | Run JavaScript in the page context. |
| `extract {table,links,meta,select}` | `extract {table,links,meta,select}` | Extract structured data from the page. |
| `fill` | `fill` | Fill an input by ref, accessible name, or selector. |
| `flow {list,init}` | `flow {run,list,init}` | Use run before a flow name or JSON file. |
| `flow-share {export,import,list,install,publish}` | `flow {export,import,list --shared,install,publish}` | Keep shared and project inventories distinct. |
| `form` | `form` | Bulk fill form fields in one command. |
| `forward` | `forward` | Navigate forward in history. |
| `frame {list,switch,main}` | `frame {list,switch,main}` | Navigate and inspect iframes. |
| `gesture` | `gesture` | Perform touch gestures. |
| `goto` | `goto` | Navigate to URL, return page title. |
| `healthcheck` | `healthcheck` | Run healthcheck across configured pages. |
| `help` | `help` | Resolve exact action paths without executing the command. |
| `hover` | `hover` | Hover over an element by ref. |
| `html` | `html` | Get page or element HTML. |
| `i18n [check,check-keys,rtl-check]` | `i18n {locales,check-keys,rtl-check}` | Use locales for the multi-locale run. Remove the check alias. |
| `intercept {add,remove,list,clear}` | `intercept {add,remove,list,clear}` | Mock or block network requests. |
| `login` | `login` | Log in using configured environment. |
| `ls` | `session list` | Remove the duplicate root command. |
| `monitor {check,history,status}` | `monitor {check,history,status}` | Select JSON globally. |
| `network` | `network` | Show network requests. |
| `offline {on,off}` | `offline {on,off}` | Simulate offline network conditions via CDP. |
| `page-eval` | `page-eval` | Run Playwright page-level operations. |
| `pdf` | `pdf [--out PATH]` | Retain generated defaults. |
| `perf` | `perf` | Measure page performance (Core Web Vitals). |
| `plugin` | `plugin ID COMMAND` | Query help with help plugin ID [COMMAND]. |
| `plugin disable` | `plugin disable` | Disable one plugin without losing its configuration. |
| `plugin enable` | `plugin enable` | Enable one installed ID in the selected session. |
| `plugin install` | `plugin install` | Accept one source. Keep help and discovery read-only. |
| `plugin ls` | `plugin list` | Show installed plugins or those enabled for the selected session. |
| `press` | `press` | Send keyboard key presses. |
| `record {start,stop,pause,resume}` | `record {start,stop,pause,resume}` | Replace --output with --out. |
| `reload` | `reload` | Reload the current page. |
| `replay [list]` | `replay {create,list}` | Generate HTML with create [label] [--out PATH]. |
| `report` | `report` | Generate an HTML QA report. |
| `responsive` | `responsive` | Capture screenshots across viewport breakpoints. |
| `restart` | `session restart NAME` | Require a positional session name. |
| `run` | `run` | Run a project script on the active page. |
| `screenshot` | `screenshot take [--out PATH]` | Retain viewport, element and diff options. |
| `screenshots {list,clean,count}` | `screenshot {list,clean,count}` | Reject positional ages. Preview with --dry-run. |
| `scroll` | `scroll` | Scroll the page or an element into view. |
| `security` | `security` | Run security audit (headers, cookies, mixed content). |
| `security-scan` | `security-scan` | Run active security scans (XSS, CSRF, clickjacking). |
| `select` | `select` | Select a dropdown option by ref, accessible name, or selector. |
| `seo` | `seo` | Run SEO audit on the current page. |
| `session list` | `session list` | Add LAST USED and optional --idle DURATION. Combine with --running. |
| `session rename` | `session rename` | Move the stopped profile, tabs and usage record together. |
| `session reseed` | `session reseed` | Require --template and --yes. Keep the session identity. |
| `session rm` | `session remove` | Require a stopped session and --yes. |
| `snapshot` | `snapshot` | Show page elements with refs. |
| `start` | `session start NAME` | Require a positional session name. |
| `status` | `session status NAME` | Require a positional session name. Report lastUsedAt. |
| `stop` | `session stop NAME` | Require a positional session name. |
| `storage {local,session}` | `storage {local,session}` | Inspect localStorage or sessionStorage. |
| `subscribe` | `subscribe` | Collect browser events until the page goes quiet. |
| `tab {list,new,rename,switch,close}` | `tab {list,new,rename,switch,close}` | Use --tab for switch, close and rename. Omit for current tab where allowed. |
| `template cancel` | `template cancel` | Discard only the pending login draft. |
| `template login` | `template login` | Create or resume the named draft, then use --draft for browser actions. |
| `template ls` | `template list` | Show saved templates. |
| `template rename` | `template rename` | Rename the saved template without renaming derived sessions. |
| `template rm` | `template remove` | Keep the explicit confirmation. |
| `template save` | `template save` | Verify and persist the draft or the explicit --from-session source. |
| `template status` | `template status` | Report pending draft state and saved template metadata. |
| `test-matrix` | `test-matrix` | Run same flow across multiple roles in parallel. |
| `text` | `text` | Return visible text content. |
| `throttle` | `throttle` | Simulate network throttling via CDP. |
| `title` | `title` | Get the page title. |
| `trace {start,stop,status,list,view,clean}` | `trace {start,stop,status,list,view,clean}` | Record, view, and manage Playwright traces. |
| `upgrade` | `upgrade` | Ask the installed binary for its management paths and recheck process identities before shutdown. |
| `upload` | `upload` | Set file(s) on a file input by ref. |
| `url` | `url` | Print the current page URL. |
| `version` | `version` | Also available through the conventional --version flag. |
| `video {start,stop,status,list,clean}` | `video {start,stop,status,list,clean}` | Record a tab as WebM and manage saved videos. |
| `viewport` | `viewport` | Get or set browser viewport size. |
| `vrt {init,baseline,check,update,list}` | `vrt {init,baseline,check,update,list}` | Visual regression testing workflow. |
| `wait {url,url-pattern,text,visible,hidden,network-idle}` | `wait {url,url-pattern,text,visible,hidden,network-idle}` | Wait for a condition before proceeding. |
| `watch` | `watch` | Watch a flow file and re-run on changes. |
| `wipe` | `wipe` | Clear all session data. |

## Updating automation

```bash
boathook session start qa --url https://example.com
boathook --session qa tab rename home
boathook --session qa --tab home screenshot take --out home.png
boathook --session qa screenshot clean --older-than 7d --dry-run
boathook --json session list --running --idle 7d
boathook session stop qa
```

In flow files move the action to the start of the argument array. For instance, use `{"cmd":"screenshot","args":["take","--out","home.png"]}` and `{"cmd":"tab","args":["switch"],"tab":"home"}`. The status query inside a flow reads the enclosing session. It has no standalone CLI route. Plugin options stay after the plugin path, including plugin-defined `--format` flags.

All built-in list actions return arrays under `data` in JSON mode. Artifact cleanup returns `dryRun`, `count` and the matched `files`. Use `--json --llms-full` for command discovery and the `actions` map for each built-in group's per-action flags and operand schemas.

## Bundled plugin and extension boundary

Keep all nine headers paths under `plugin headers`. Verify `list`, `set`, `remove`, `replace` and `verify` against header values. Verify `scope list`, `scope add`, `scope remove` and `scope all` against the host scope. Plugin authors own additional verbs. Discovery reads each manifest and reserves the management names so an installed ID cannot hide a built-in action.

## Time and concurrent use

The session daemon owns a separate atomic usage record. A successful startup and the start and end of admitted work advance a high-water mark. Overlapping calls may finish in any order. Read-only inventory, status and help queries do not renew the timestamp. Stopping preserves it. A clock rollback never lowers it. The timestamp uses ISO 8601 UTC with milliseconds, such as `2026-12-15T00:00:00.000Z`. JSON uses `lastUsedAt: null` for unknown history. Text uses a dash. Never infer use from a profile or configuration file timestamp.

`session list --idle 7d` takes a single UTC cutoff and excludes unknown or busy sessions. Durations use elapsed time, with 24 hours per day. A listing is a snapshot. Recheck the session before confirming removal. A separate explicit removal command still requires a stopped session and `--yes`.
