# boathook

English · [简体中文](README.zh-CN.md)

boathook runs named Chrome sessions for people and agents. Each session keeps its own browser profile and can be controlled from a new terminal. Page commands, TypeScript scripts, and plugins share the same session.

## Install and open a session

Install the latest stable release on Linux x86-64 or macOS (Apple Silicon and Intel).

```bash
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/Mobiwuhu/boathook/main/install.sh | bash -s -- --latest'
```

The installer puts `boathook` in `~/.local/bin` and downloads the Chrome for Testing version pinned in the release. Bun is built into the boathook executable. Running the command again reuses the installed files for the same version. To install from a downloaded archive, unpack it and run `bash install.sh`.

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

Session, Space, and template names accept 1–64 ASCII characters. Start with a letter or digit. The remaining characters may also include `.`, `-` and `_`.

New sessions stay open for up to 24 hours of inactivity. Idle shutdown and `stop` save the profile and tab URLs. Start the same name to restore them. The default state directory is `~/.boathook`. Set `BOATHOOK_STATE_DIR` for isolated runs and `BOATHOOK_CHROME_EXECUTABLE` to select a Chrome binary for new sessions.

Use `boathook session rename OLD NEW` on a stopped session, then run `boathook start NEW` to restore its profile, configuration, and tabs.

`stop` asks all active commands to cancel and gives them a few seconds to finish. For a stuck session, run `boathook stop NAME` followed by `boathook start NAME` to restore the last saved tabs. `boathook restart NAME` combines both steps. If a tab checkpoint write fails during a regular stop, the session stays open so you can retry.

A saved tab whose page is unavailable keeps its URL for the next start.

Run `boathook --help` for available commands and `boathook help snapshot` for a page command's arguments. Agents can inspect the catalog with `boathook --json --llms-full`. Put global options such as `--json` before the command to receive a structured result.

## Group tabs with Spaces

A new session starts in the reserved `default` Space. Each Space has its own tabs and selected tab. All Spaces share the session's Chrome profile, sign-in state, and plugin configuration.

```bash
boathook --session qa space new ai
boathook --session qa --space ai goto https://example.org
boathook --session qa:ai snapshot -i
boathook --session qa --space default tab list
boathook --session qa space list
boathook --session qa space switch ai
boathook --session qa space close ai
```

`space new` creates a blank tab in the background and prints a target such as `qa:ai`. The JSON response provides the same value in `data.target`. `space list` shows targets and tab counts. `*` marks the Space selected for display.

Use `--space NAME` or `--session SESSION:SPACE` to target that Space's selected tab for a command. A session name alone targets `default`. Use `--tab ID` to target a specific tab in the session. When you supply both a Space and a tab ID, the tab must belong to that Space. Flow steps inherit the entry Space. `tab switch` sets the selected tab for CLI commands. `space switch` brings a Space's selected tab to the front in Chrome.

Page commands and page plugins resolve their tab after earlier exclusive session operations finish. The tab stays fixed for that command. Commands on the same tab run in order through cleanup, including after a timeout. Different tabs can run in parallel, even within one Space. If a bound tab closes before execution, the command returns `TAB_GONE`.

Scripts, Flows, session-scoped plugin commands, and changes to shared browser resources run exclusively in the session. Each Flow step resolves its target within that execution, so a step can change the selected tab used by later steps. External tab and Space commands wait until the Flow finishes. Use the session name for lifecycle commands and shared configuration changes. Use `tab new` to open a managed tab. Popups from managed tabs join their opener's Space.

Use `dialog status` to inspect a pending dialog. While a page operation waits for an answer, `dialog accept` or `dialog dismiss` on that tab resumes the same operation. If its execution times out, boathook dismisses its pending dialog and waits for cleanup. A page operation that starts with an unanswered background dialog returns `DIALOG_PENDING`.

`space close NAME` closes that Space's tabs and removes it. Closing the active Space returns to the last selected tab in `default`. The session always keeps `default`. Restarting restores the Spaces, their tab URLs, and the selected Space and tab.

## Upgrade an installation

```bash
boathook upgrade --check
boathook upgrade
```

On Linux x86-64, `upgrade` checks the latest stable release from the recorded GitHub repository. On macOS, download the installer and run `bash install.sh --latest` from a terminal.

The installer verifies the release and checks Chrome before asking to stop running sessions in the installation's state directory. After you confirm, it stops each session with the previous CLI, then switches the command to the new release. If a session fails to stop, the command still points to the previous release. Run `boathook start NAME` to reopen a stopped session with its saved profile and tab URLs.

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

## Architecture

The software map shows the components of one session daemon and its connections to the CLI, Chrome and local state. Open a component to see its responsibilities, invariants and source files. [Model](docs/model.c4) · [View](docs/views.c4)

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
