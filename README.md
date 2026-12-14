# boathook

English · [简体中文](README.zh-CN.md)

boathook runs named Chrome sessions for people and agents. Each session keeps its own browser profile and can be controlled from a new terminal. Page commands, TypeScript scripts, and plugins share the same session.

## Install and open a session

Install the latest stable release on Linux x86-64 or macOS (Apple Silicon and Intel).

```bash
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/Mobiwuhu/boathook/main/install.sh | bash -s -- --latest'
```

The installer puts `boathook` in `~/.local/bin` and downloads the pinned versions of Chrome for Testing and FFmpeg. Bun is built into the boathook executable. Running the command again reuses the installed files for the same version. To install from a downloaded archive, unpack it and run `bash install.sh`.

To install from a source checkout, use the Bun version in `.bun-version` and run `bash setup.sh`. Set `BOATHOOK_CHROME_EXECUTABLE` to the path of an installed Chrome before running `setup.sh` to use that browser. To build and check the executable in the checkout, use an installed Chrome and run these commands.

```bash
bun install --frozen-lockfile
bun run build
./dist/boathook --json doctor
```

The commands below assume `boathook` is on PATH. Start a session, inspect the interactive elements, and use the element references in the snapshot to click or fill fields.

```bash
boathook start qa --url https://example.com
boathook --session qa snapshot -i
boathook --session qa screenshot
boathook stop qa
boathook start qa
```

Session and template names accept 1–64 ASCII characters. Start with a letter or digit. The remaining characters may also include `.`, `-` and `_`.

New sessions stay open for up to 24 hours of inactivity. Idle shutdown and `stop` save the profile and tab URLs. Start the same name to restore them. The default state directory is `~/.boathook`. Set `BOATHOOK_STATE_DIR` for isolated runs and `BOATHOOK_CHROME_EXECUTABLE` to select a Chrome binary for new sessions.

Use `boathook session rename OLD NEW` on a stopped session, then run `boathook start NEW` to restore its profile, configuration, and tabs.

`stop` cancels active commands and gives them a few seconds to finish. It returns after checking that Chrome has released the profile. The JSON result includes a `checkpoint` of `saved` when the stop recorded the current tabs, or `retained` when recovery relies on the last successful save. Use `boathook start NAME` to reopen a stopped session. `boathook restart NAME` combines both steps. If a regular stop fails to write the tab checkpoint, the session stays open so you can retry.

A saved tab whose page is unavailable keeps its URL for the next start.

Run `boathook --help` for available commands and `boathook help snapshot` for a page command's arguments. Agents can inspect the catalog with `boathook --json --llms-full`. Put global options such as `--json` before the command to receive a structured result.

## Name and target tabs

Tabs in a session share its Chrome profile, sign-in state, and plugin configuration. Give two tabs names so two callers can target their own pages.

```bash
boathook --session qa tab new https://example.org/chat --name codem
boathook --session qa tab new https://example.org/plan --name wbs
boathook --session qa --tab codem snapshot -i
boathook --session qa --tab wbs tab switch
boathook --session qa --tab codem tab rename chat
boathook --json --session qa tab list
```

Tab names are optional and unique within the session. They follow the session name rules and are case-sensitive. The `t-` prefix is reserved for generated IDs. Pure numbers are reserved for tab positions. `tab list` shows the 1-based position, ID, optional name, title, URL, and current tab.

Use `--tab NAME` or `--tab ID` to target a page for one command. The daemon resolves an explicit name when it receives the request. Without `--tab`, the daemon selects the current tab when the command can run. `tab new` and `tab switch` set the CLI's current tab. Renaming a tab preserves its ID. If a pinned tab closes before execution, the command returns `TAB_GONE`.

Commands on one tab run in order through cleanup. Commands on different tabs can run in parallel. Scripts, Flows, tab management, and changes to shared configuration take an exclusive turn in the session. A Flow step can select a tab for that step or change the current tab with `tab switch`. Popups from managed pages join the session as unnamed tabs.

Use `dialog status` to inspect a pending dialog. While a page operation waits for an answer, `dialog accept` or `dialog dismiss` on that tab resumes the same operation. If its execution times out, boathook dismisses its pending dialog and waits for cleanup. A page command waits for an existing dialog before sending browser actions.

Use `tab close` to close the current tab, or pass a position, ID, or global `--tab` to choose a specific one. Closing the current tab selects the next tab in list order or the preceding one when the closed tab was last. Session restart restores tab IDs, names, URLs, and the current selection. A session with zero tabs stays empty until you open a tab or start with an explicit URL.

## Upgrade an installation

```bash
boathook upgrade --check
boathook upgrade
```

On Linux x86-64, `upgrade` checks the latest stable release from the recorded GitHub repository. On macOS, download the installer and run `bash install.sh --latest` from a terminal.

The installer verifies the release and checks Chrome, saved tab files, and the plugin entries each session uses. It lists incompatible sessions before asking to stop running sessions. From an extracted release, `bash install.sh --dry-run` runs the compatibility check against the selected state directory.

After you confirm, the installer stops each session with the previous CLI and switches the command after the sessions have stopped and saved their state. Compatibility or shutdown errors keep the previous release active. Run `boathook start NAME` to reopen a stopped session with its saved profile and tab URLs.

For an unattended upgrade, pass `--yes` to `boathook upgrade` or to the installer to authorize stopping sessions.

Use `boathook upgrade --repo OWNER/REPO` to specify the source repository, or `boathook upgrade --archive ./boathook-linux-x64-0.2.0.tar.gz` to upgrade from a local release. Run `boathook --json upgrade --check` to report the installed and available versions without installing.

## Templates and scripts

Open a login draft by template name. Complete sign-in in the draft, then save it for new sessions.

```bash
boathook template login work --url https://staging.example.com/
boathook --template work snapshot -i
# After signing in and checking the account
boathook template save work
```

To add a site later, run `boathook template login work --url https://support.example.com/` and save after sign-in. To resume an unfinished draft, run `boathook template login work`. The first URL stays the default entry.

Each successful save replaces the previous template snapshot. Sessions that already copied the template keep their own profiles.

Use `boathook template rename OLD NEW` to rename an existing login template.

```bash
boathook start regression --template work
boathook --json --session regression run ./check.ts --input-json '{"case":"smoke"}'
```

The script exports a default function that receives `{ page, context, input, args, signal }`. It can use Playwright APIs and import project dependencies. Pass `signal` to operations that support cancellation. While a command is running, `boathook status qa` shows its name and elapsed time in milliseconds.

## Run a flow

Save reusable steps in the project's `flows/check.json`. Use the same command and arguments you would pass on the CLI.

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

To run a file directly, use `flow ./check.json`. For a plugin step, add `{ "cmd": "plugin", "args": ["headers", "list"] }` to a flow whose session has `headers` enabled.

Use `flow init smoke` to scaffold a file and `flow list` to find saved flows. In CI, redirect `--reporter junit` to an XML file. A failed step produces a report and a nonzero exit code. See `boathook help flow` for all options.

Use `--json` to read an `attachments` array in command receipts, including failures that already produced evidence. Screenshots, traces and plugin evidence use entries with `name`, `path` and `contentType`. Flow JSON includes the attachments for each step. JUnit includes file references in the step's `<system-out>`.

## Chrome launch arguments

On first install, both the release installer and `setup.sh` create `~/.boathook/config.json` (or `$BOATHOOK_STATE_DIR/config.json`) if it is missing. They preserve existing files. Reinstalls and upgrades leave your settings alone.

```json
{"browser":{"chrome":{"args":["--disable-features=LocalNetworkAccessChecks"]}}}
```

This disables Chrome’s local network access checks for every site in new sessions. For untrusted sites, set `browser.chrome.args` to `[]` in the file or use the `plain` example below.

```bash
boathook config validate --config-json '{}'
boathook start custom --config-json '{"browser":{"chrome":{"args":["--lang=en-US"]}}}'
boathook start plain --config-json '{"browser":{"chrome":{"args":[]}}}'
```

The session array replaces the entire local array. Omit it to inherit local defaults, or pass `[]` to opt out. The main browser and temporary role browsers use the same saved settings. Reopening a session keeps its snapshot. To refresh defaults, run `boathook restart NAME --config-json ...` with the full session JSON, including any plugins, and omit `browser.chrome.args`.

Use one trusted `--flag` or `--flag=value` per entry. boathook passes these to Patchright in order. Chrome resolves repeated switches, so a switch such as `--disable-features` may override upstream defaults. Keep credentials out of flags. They appear in process arguments and session files. boathook manages the profile, debugging connection, instance identity, headless mode, user agent and proxy.

## Session configuration and plugins

Install optional plugins with `boathook plugin install SPEC`, then select them for a session with `--plugin ID` or startup JSON. Use `plugin enable` or `plugin disable` with `--session NAME` to change which plugins load. Plugin configuration commands apply and save their changes to a running session. [Example plugin](examples/plugin-example.ts)

The example uses the `headers` plugin included in releases built with `--with-plugins`.

~~~bash
boathook start qa-headers --plugin headers
boathook --session qa-headers plugin headers set x-debug-mode preview
boathook --json --session qa-headers config inspect
~~~

## Verify a checkout

```bash
bun run check
bun test
bun run build
bun run test:integration
bun run test:network
```

The last two commands run the built CLI with Chrome, isolated profiles, and local test servers. The network suite also uses OpenSSL. The repository's composite GitHub Action lives in `.github/actions/boathook` and accepts command arguments as a JSON array.

With Java and TLC installed, replay the bounded model for tab selection, command ordering, and browser cleanup. The `parallel` scenario prints a trace with two tabs executing browser calls at the same time. [TLC release](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4) · [Session model](test/model/SessionControl.tla)

~~~sh
BOATHOOK_TLC_JAR=/absolute/path/to/tla2tools.jar sh test/model/check.sh
BOATHOOK_TLC_JAR=/absolute/path/to/tla2tools.jar sh test/model/check.sh parallel
~~~

## Architecture

The software map shows the process and storage boundaries, how a command gets access to a tab or the session, and how managed pages and plugins prepare and release their resources. A page command inherits tab selection, deadlines, and cleanup from the runtime. A session command can update shared configuration. Flows reuse the same command path while holding the session until their last step settles. [Model](docs/model.c4) · [Views](docs/views.c4)

Update the model before changing a component boundary, state ownership or a dependency. Preview the proposed components and relationships before implementing the change. Review the model and implementation together.

```bash
bun x --bun likec4@1.61.1 validate --max-warnings 0 .
bun x --bun likec4@1.61.1 start .
```

## Release versioning

Use Conventional Commits on changes that land on `main`.

- `fix(scope): description` bumps patch, and `feat(scope): description` bumps minor.
- A `!` before the colon or a `BREAKING CHANGE:` footer bumps major, including from `0.x` to `1.0.0`.
- Maintenance commits such as `chore`, `docs`, `test`, `ci`, and `refactor` trigger a release only when marked as breaking.

After `main` passes CI, the release workflow applies the highest bump since the previous release to the CLI and both npm packages. It skips batches with no release-worthy commits. When squashing a PR, preserve its Conventional Commit type and any breaking marker or footer in the commit that lands on `main`. [Release workflow](.github/workflows/release.yml)

## License

boathook is distributed under the MIT License. [MIT License](LICENSE)
