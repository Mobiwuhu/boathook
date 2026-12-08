# boathook architecture

## Named sessions

```bash
boathook start worker-1 --url https://example.com
boathook --session worker-1 snapshot -i
boathook ls
boathook stop worker-1
boathook start worker-1
```

Each name identifies one daemon, one persistent Chrome context, a private profile, and a Unix socket. The CLI selects the daemon by name. Within a session, `tab list` shows stable tab IDs that agents can address with `--tab`. A snapshot ID binds an element reference to the tab state where it was read.

On the first launch from a login template, the supervisor copies the template profile. Later launches read that session's profile and `tabs.json`. Running sessions remain available between CLI calls. The state root defaults to `~/.boathook` and can be overridden with `BOATHOOK_STATE_DIR`.

## Source layout

```text
apps/cli/                        # @boathook/cli: input and receipts
└── src/                         # CLI entry points
    ├── boathook.ts              # Select the session and route commands
    └── cli/                     # Product commands and shared CLI preparation
        ├── program.ts          # Session, template and installation commands
        ├── prepare.ts          # Resolve paths and read script input
        ├── batch.ts            # Read batches and render per-command receipts
        ├── discovery.ts        # Help and agent command discovery
        ├── completions.ts      # Shell completion from command descriptions
        ├── version.ts          # Display the CLI package version
        └── release.ts          # Archive names shared by upgrade and the release scripts
packages/                       # Runtime and plugin workspaces
├── core/                       # @boathook/core: sessions and execution
│   └── src/                    # Core implementation
│       ├── index.ts            # Public Core exports for the CLI
│       ├── session/            # Session locks, supervision and records
│       ├── config/             # Session configuration and command settings
│       ├── ipc/                # Socket client, authentication and wire protocol
│       ├── daemon/             # Session daemon
│       │   ├── execute.ts      # Admission, idle expiry and shutdown
│       │   ├── scheduler.ts    # Queue, deadlines and active request ownership
│       │   ├── dispatch.ts     # Single/batch dispatch and result aggregation
│       │   └── server.ts       # Authenticated Unix socket transport
│       ├── commands/           # Browser command handlers and declarations
│       │   ├── run.ts          # Public script schemas and script execution
│       │   ├── flags.ts        # Argument helpers for commands that parse argv
│       │   ├── a11y/           # Accessibility command and coverage report
│       │   ├── compliance/     # Compliance command and tracker classification
│       │   ├── crawl/          # Crawl command and its engine
│       │   ├── record/         # Record command and its event recorder
│       │   └── definitions/    # Scope, arguments, help and execution policy
│       ├── browser/            # Browser lifecycle, tabs and CDP capture
│       │   ├── tabs.ts         # Tab state and network record type
│       │   ├── cdp-console.ts  # Console capture and record type
│       │   └── cdp-accessibility.ts # Full accessibility tree capture
│       ├── plugins/            # Load plugins and transact configuration
│       ├── flows/              # Workflow execution, reports and webhook notifications
│       ├── artifacts/          # Generated files, retention and screenshot comparison
│       ├── storage/            # Private directories, state paths and atomic file writes
│       └── runtime/            # Executable lookup, logging and timeouts
├── plugin-sdk/                 # @boathook/plugin-sdk: public plugin contract
│   └── src/                    # SDK source distributed in the npm package
│       ├── index.ts            # Main SDK exports
│       ├── manifest.ts         # Public plugin manifest format and generator
│       ├── plugin/             # Plugin types, command definitions and errors
│       └── utilities/          # Public helpers for buffers and regex patterns
└── headers/                    # @boathook/headers: optional header rules
```

`apps/cli/src` owns the process entry point, command arguments and output. It calls Core through `@boathook/core` and loads `@boathook/core/daemon` in daemon mode. Bun compiles both into `dist/boathook`.

Keep a helper with its command when that command is its only runtime caller. For example, `commands/crawl/handler.ts` calls `commands/crawl/engine.ts`. When several features share an operation, place it with the feature that owns the data. For example, `screenshot`, `diff` and `vrt` share `artifacts/visual-diff.ts`.

`packages/core/src` holds session supervision, template persistence, Unix socket transport, browser lifecycle, page commands, flows and the plugin host. Built-in and external plugins use `@boathook/plugin-sdk` for types, commands, errors and browser capabilities.

Browser record types belong to the browser layer. The dependency check rejects imports from `browser/` into `commands/`, including type-only imports.

## Lifecycle and dispatch

The supervisor holds a session lock while it prepares or stops a daemon. The candidate daemon loads its plugin declarations and validates options through a private Bun IPC channel. For a restart, the supervisor waits for a successful validation, stops the running daemon, then sends a navigation plan based on the saved tabs. The candidate opens Chrome, initializes the session, and publishes its process record after the socket is ready. If startup fails after the old daemon has stopped, the supervisor tries once to reopen the session with its prior settings, profile, and tab addresses. The command reports the startup error and the recovery outcome.

The CLI sends one command or batch to an authenticated Unix socket. The daemon schedules commands for one session and resolves the target tab for handlers that need a page. The CLI derives its socket wait from the same queue and command timeouts. A queue timeout returns `COMMAND_NOT_STARTED`. An operation that has begun can return `COMMAND_OUTCOME_UNKNOWN` while it still owns the queue.

Mark explicit file operands and options with `callerPath()` in the command definition. Use `z.array(callerPath())` for file lists, or `callerPath("view")` for an operand that is a path only in the `view` subcommand. Single commands and batches use the same schema in `cli/prepare.ts` to resolve these values against the caller's working directory. Omitted paths still use the handler’s artifact defaults. The `run` argument schemas live with the Core script command and also supply help and completion. CLI reads `--input` files or standard input and sends the resulting JSON to the daemon; scripts execute there with the selected page. Standalone `status NAME` remains a supervisor query so it also works for stopped sessions. Batch `status` refers to the batch's session.

`CommandScheduler` owns the active request until both its reply and any outstanding browser operation have settled. Idle expiry and graceful shutdown consult that same ownership. A reply timeout does not cancel the underlying Playwright operation or release the next command. Graceful shutdown waits up to five seconds for the active request; a browser disconnect skips this wait.

The daemon handles `SIGTERM`, `SIGINT`, and `SIGHUP`. Chrome launch disables Playwright's own signal handlers so they cannot close the browser ahead of request draining and plugin cleanup.

The daemon binds the session socket before opening Chrome. Once startup completes, it answers authenticated instance probes outside the browser command queue. On `stop NAME`, the daemon stops accepting commands, saves the tab snapshot, runs plugin cleanup, closes Chrome and removes the process record and token. It releases the listening socket last so the next daemon can use the profile. Idle expiry and termination signals use the same shutdown path. If Chrome disconnects first, the daemon preserves the last saved tab snapshot and runs the plugin cleanup hooks.

After a host reboot, use `boathook start NAME` with the existing state directory. While holding the session lock, the supervisor checks the socket before launching Chrome. A refused connection to a leftover socket allows its removal. A live listener, an inconclusive probe or a non-socket file prevents takeover. The new daemon uses the saved configuration and profile.

The daemon registers its cleanup after it takes ownership of the session. A candidate that fails validation leaves the running daemon's files intact. A failure after takeover runs the same resource cleanup, and the supervisor can reopen the prior session. A batch `status` reads the same session state as the standalone status command.

Starting with `--config-json` supplies the initial settings. The daemon stores them in the session record and loads local and global flow files alongside them. Plugin configuration commands validate the next options, apply them to the browser, and atomically save the session record. Startup settings can be replaced on restart. [Configuration reference](configuration.md)

The browser layer installs an internal Chrome network extension before navigation. Plugins receive capabilities scoped to their IDs. Their commands and hooks share session-local state. See [plugin authoring](plugins.md).

The repository includes the browser commands and the files needed to build and test them.
