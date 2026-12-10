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

Session and template names accept 1–64 ASCII characters. Start with a letter or digit. The remaining characters may also include `.`, `-` and `_`.

New sessions stay open for up to 24 hours of inactivity. Idle shutdown and `stop` save the profile and tab URLs. Start the same name to restore them. The default state directory is `~/.boathook`. Set `BOATHOOK_STATE_DIR` for isolated runs and `BOATHOOK_CHROME_EXECUTABLE` to select a Chrome binary for new sessions. [Session lifecycle](docs/sessions-and-tabs.md)

Use `boathook session rename OLD NEW` on a stopped session, then run `boathook start NEW` to restore its profile, configuration, and tabs.

A saved tab whose page is unavailable keeps its URL for the next start. If `stop` cannot save the tab URLs, it returns an error and leaves the session running so you can retry.

Run `boathook --help` for available commands and `boathook help snapshot` for a page command's arguments. Agents can inspect the catalog with `boathook --json --llms-full`. Put global options such as `--json` before the command to receive a structured result. [Command guide](docs/commands.md)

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

Use `boathook template rename OLD NEW` to rename an existing login template. [Template management](docs/authentication.md#rename-a-login-template)

```bash
boathook start regression --template work
boathook --json --session regression run ./check.ts --input-json '{"case":"smoke"}'
```

The script exports a default function that receives `{ page, context, input, args }`. It can use Playwright APIs and import project dependencies. [Browser login](docs/authentication.md)

## Session configuration and plugins

Install optional plugins with `boathook plugin install SPEC`, then select them for a session with `--plugin ID` or startup JSON. Use `plugin enable` or `plugin disable` with `--session NAME` to change which plugins load. Plugin configuration commands apply and save their changes to a running session. [Session configuration](docs/configuration.md) · [Plugin guide](docs/plugins.md)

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

The last two commands run the built CLI with Chrome, isolated profiles, and local test servers. The network suite also uses OpenSSL. The repository's composite GitHub Action lives in `.github/actions/boathook` and accepts command arguments as a JSON array. [Development and releases](docs/development.md) · [Architecture](docs/architecture.md)

## Release versioning

Use Conventional Commits on changes that land on `main`.

- `fix(scope): description` bumps patch, and `feat(scope): description` bumps minor.
- A `!` before the colon or a `BREAKING CHANGE:` footer bumps major, including from `0.x` to `1.0.0`.
- Maintenance commits such as `chore`, `docs`, `test`, `ci`, and `refactor` trigger a release only when marked as breaking.

After `main` passes CI, the release workflow applies the highest bump since the previous release to the CLI and both npm packages. It skips batches with no release-worthy commits. When squashing a PR, preserve its Conventional Commit type and any breaking marker or footer in the commit that lands on `main`. [Release workflow](docs/development.md#publish-and-verify-upgrades)

## License

boathook is distributed under the MIT License. [MIT License](LICENSE)
