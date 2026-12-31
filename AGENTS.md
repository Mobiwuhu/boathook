# AGENTS.md

Instructions for AI coding agents working with this codebase.

<!-- opensrc:start -->

## Source Code Reference

Source code for dependencies is available in `opensrc/` for deeper understanding of implementation details.

See `opensrc/sources.json` for the list of available packages and their versions.

Use this source code when you need to understand how a package works internally, not just its types/interface.

### Fetching Additional Source Code

To fetch source code for a package or repository you need to understand, run:

```bash
bunx opensrc <package>           # npm package (e.g., bunx opensrc zod)
bunx opensrc pypi:<package>      # Python package (e.g., bunx opensrc pypi:requests)
bunx opensrc crates:<package>    # Rust crate (e.g., bunx opensrc crates:serde)
bunx opensrc <owner>/<repo>      # GitHub repo (e.g., bunx opensrc vercel/ai)
```

<!-- opensrc:end -->

## Development

- **Greenfield project:** Maintain one current contract for CLI commands, configuration, plugin APIs and on-disk state. When a contract changes, update its callers, plugins, docs and tests together and remove the superseded path. Keep aliases, dual reads and compatibility fallbacks out of the CLI and daemon. Only the release installer imports JSON or upgrades SQLite. Keep migration code in the verified archive and out of the installed runtime. Append a numbered step to `packages/core/src/storage/sqlite/migrations.ts` for each format change. Use deterministic SQL without transaction control. Preserve shipped steps. The build serializes the current initial database from this history, including seed data and SQLite-managed objects. The installer imports legacy JSON at V1 and applies the same steps. Keep an independent schema fixture for each released version in `test/fixtures/`. Compare initial data on fresh installs and backfilled data on direct and skipped-version upgrades.
- **Bun-first:** Use the Bun version in `.bun-version` for the CLI, daemon, project-owned scripts, dependency installation, tests, lint and release builds. Use `bun install --frozen-lockfile` for dependencies, `bun test` for tests and `bun x --bun` for package binaries. The `--bun` flag also runs tools whose executable uses a Node shebang. Product development and installation must work without a separate Node.js or npm installation.
- **Workspace dependencies:** Declare direct dependencies in the consuming package. Store third-party versions in the root `workspaces.catalog` and use `catalog:` in package manifests. Use `workspace:*` for local packages. Maintain a single root `bun.lock`.
- Prefer Bun APIs when they simplify the implementation. Bun-compatible `node:*` standard library imports are fine for portability, file locking, atomic filesystem operations and existing integrations. Commands configured by users for their own projects may use their project's runtime.
- **User-facing text:** Use message keys from the private `@boathook/i18n` workspace package for errors, help, prompts and reports. Add English and Simplified Chinese for every key. Resolve shared schema errors at validation time with `{ error: () => t(...) }`. Comments can use Chinese. Keep command names, protocol values and page content independent of language. Run `bun run lint:i18n`. After editing installer messages, run `bun run lint:i18n --write-shell`.
- **Lint and format:** Run `bun run check:fix` before committing to auto-fix lint and formatting issues.
- **Git hooks:** Run `bun run hooks:install` to install the repository hooks when Git uses its default hooks directory. With a managed `core.hooksPath`, run the repository's Lefthook checks explicitly.
- **Tests:** `bun test`
- **Build binary:** `bun run build` writes `dist/boathook`.

## Release commits

- Use Conventional Commits. `fix` bumps patch and `feat` bumps minor. Put `!` before the colon or add a `BREAKING CHANGE:` footer for a major bump, including from `0.x`. Describe the migration in the commit message.
- Treat CLI changes as compatible when existing plugins work without modification and scripting commands such as `run-code` still accept and pass through existing arguments with the same meaning. In that case, omit `!` and the `BREAKING CHANGE:` footer, even when tightening command validation or adding JSON receipt fields.
- Use `chore`, `docs`, `test`, `ci`, or `refactor` for maintenance changes that do not affect the release version. Preserve the type and any breaking marker or footer when squashing.
- CI chooses the highest bump since the previous release after `main` passes. A batch containing only regular maintenance commits skips automatic publication. [Release rules](README.md#release-versioning)

## boathook Browser QA Tool

boathook is a CLI for browser automation in named, persistent sessions. Use `boathook` for the product name in documentation and user-facing text.

- **Binary:** Build with `bun run build` and run `dist/boathook`.
- **Tool choice:** Prefer boathook for browser QA in this project.
- **Browser QA:** Start with `boathook session start NAME --url URL`, then use `boathook --session NAME snapshot -i` and other page commands.
- **Help:** Run `boathook --help` for the command list and `boathook help COMMAND` for usage.
- **Session workflow:** Use `boathook help tab` for tab selection and `README.md` for session and template examples.
- **Command scope:** Check the command catalog before adding a command. Extend the owning action for new inputs or outputs. Keep one public path per operation.
- **Command definitions:** Use a verb for page operations and a noun followed by an explicit action for managed resources. Register the full path and inputs in the owning resource. Groups have no default action. Socket messages use `command` and named `input`. Use an inspection context for inventory. Session admission and completion own `LAST USED`.
- **Command tests:** Check the same path in help, completion, JSON discovery and execution. Cover missing and surplus arguments, repeated scalar options and positional values that match action names. Verify named input at the socket boundary.
- **Architecture:** Keep only LikeC4 sources in `docs/`. Before changing component boundaries, state ownership or dependencies, update `docs/model.c4` and preview the daemon component view. Update `docs/views.c4` if its scope or presentation changes. Validate from the repository root with `bun x --bun likec4@1.61.1 validate --max-warnings 0 .` and review the model with the implementation.
- **Independent checkout:** The product repository supplies build and verification inputs. Use `bun run test:integration` and `bun run test:network` to verify the compiled CLI.
- **Session execution:** Keep target selection in the tab registry, admission in the scheduler, and browser-call completion in the browser runtime. When changing these boundaries, update the relevant CLI regression and replay `test/model/check.sh` for selection, ordering, or ownership changes.

### Plugins

The global and session configurations select plugins by ID. The public hooks and invocation types live in `packages/plugin-sdk/src/plugin/types.ts`.

- Declare plugins with `definePlugin`. Use API 6 and register `command.page`, `command.session` or configuration-only `command.inspect` in the factory. Keep live state and resource cleanup in the session instance.
- `packages/core/src/plugins/host.ts` owns plugin lifecycle, command dispatch, and configuration commits. `packages/core/src/plugins/modules.ts` validates plugin exports and manifests.
- **Session configuration:** Declare each setting once in `packages/core/src/config/fields.ts` using `global`, `follow` or `snapshot`. The tree drives both input schemas, selection, persistence and inspection. Group independently inherited settings together. Wrap an object as one field when it must be replaced as a unit. Mark sensitive values so inspection omits them. `--config PATH` and `--config -` replace all session overrides. A plain reopen keeps explicit overrides and startup snapshots, refreshing inherited plugins and `session.stopIfIdleFor`. Persist only the affected plugin ID on a plugin change. Resolve session defaults before computing the revision and publish the resulting values and initial tabs together through the session store. Runtime, status and inspection read those values directly. Keep global-only settings live. When changing inheritance or inspection, run `sh test/model/check.sh config` and the compiled network tests.
- **Plugin API and examples:** See `packages/plugin-sdk/` and `packages/headers/`.
- **Persistence:** Use the settings, session and template contracts in `packages/core/src/storage/contract.ts`. Only `storage/bootstrap.ts` selects the implementation. Keep database calls, SQL, transaction control and native error mapping inside the adapter. Hold no database locks across plugin or browser operations. Use the writer's own revision for subsequent saves. Publish configuration, initial tabs and activation together. Persist final activity and remove the matching instance together after browser shutdown. Preserve offline log export and verified shutdown when storage fails. Store startup reservations, connection credentials and cleanup registration in `boathook.db`. Keep the socket and private `daemon-instance.json` (only instance ID and PID) alongside the profile under `sessions/<key>/`. Verify OS identity for emergency stops. Keep stable name locks under `locks/`. A template version owns its profile at `templates/<version>/`. Renaming a template changes only the catalog.
