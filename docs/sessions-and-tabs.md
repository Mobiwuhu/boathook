# Sessions and tabs

```bash
boathook start worker-1 --url https://example.com
boathook start worker-2 --url https://example.com
boathook ls
boathook --json --session worker-1 snapshot -i
boathook --json --session worker-2 tab list
```

Each session has a persistent Chrome profile, daemon, and private Unix socket. The CLI selects a session with `--session NAME` or `BOATHOOK_SESSION`. Calls from a new terminal address the same running browser.

`boathook ls` reports `unknown` for a daemon whose identity it cannot confirm, for example when the daemon misses the probe deadline. Other sessions keep their own status. `ls --running` includes only sessions confirmed to be running.

After rebooting the host, run `boathook start NAME` with the same state directory. It starts a browser with the saved profile and settings. Once it returns, `boathook --session NAME snapshot -i` reads the page. Concurrent starts for the same name share one browser.

Create another page in a session with `boathook --session worker-1 tab new URL`. Tabs share the session profile. Agents can use the tab ID from `boathook --json --session worker-1 tab list` with `--tab ID`. For an element action based on a snapshot, pass its `--snapshot-id ID` with the tab ID.

Use `tab switch INDEX_OR_ID` or `--tab ID tab switch` to activate a tab. `tab close` accepts the same ways to select a tab and defaults to the active tab. If you pass both `--tab` and a positional target, they must identify the same tab. When provided, `--snapshot-id ID` is checked on that tab.

```bash
boathook stop worker-1
boathook start worker-1
```

Stopping closes Chrome and saves the active tab and tab URLs. Starting the same name opens the saved profile and restores the tabs. Use `boathook --session NAME plugin enable ID` or `plugin disable ID` to change which plugins load with the same profile. Use `restart NAME --config-json JSON` to submit a complete startup configuration. Use `boathook ls --running` to see active daemons.

New sessions close after 24 idle hours by default. A command in progress keeps the browser alive, and the idle timer resets when it finishes. Automatic closure saves the profile and tab URLs just like `stop`. Set a timeout in seconds with `boathook start NAME --idle-timeout SECONDS` or change an existing session's timeout with `boathook restart NAME --idle-timeout SECONDS`. Use `boathook --json status NAME` to read the session's `idleTimeout`.

To create a session with a saved sign-in, run `boathook start worker-1 --template LOGIN` with a new name. The profile is copied on the first launch. Use two names with the same template to test in two independent profiles.

## JSON command results

With `--json`, built-in display text appears in `data.text`. A page titled `42` produces `{"text":"42"}` as the data for `title` and for that entry in a batch. Structured outputs such as snapshots and script return values keep their JSON types.

When an upgrade needs to stop running sessions, it asks for confirmation before stopping them. After upgrading, use `boathook start NAME` to reopen a saved session. If the upgrade reports a socket owned by another release, use the executable that started that session to stop it, then retry the upgrade. Reload the script from `boathook completions SHELL` to use nested shell completions.

## Rename a session

```bash
boathook stop worker-1
boathook session rename worker-1 regression
boathook start regression
```

Choose an unused name. Renaming moves the saved profile, configuration, tabs, and artifacts to the new name. Use the new name in subsequent commands and in `BOATHOOK_SESSION` if set. Save a pending login as a template before renaming its session.
