# Browser login

A named session keeps its Chrome profile. Sign in once, stop the session, and reopen it with the same name to resume using that profile. Use a login template to provision separate sessions from the same starting login. [Sessions and tabs](sessions-and-tabs.md)

## Sign in and save a template

Open the first site in a named draft. Use the usual page commands with `--template` to sign in and check the account. If you need a second site, open a tab in the same draft. Save once after both sign-ins.

```bash
boathook template login staging --url https://staging.example.com/
boathook --template staging snapshot -i
boathook --template staging tab new https://support.example.com/
boathook template save staging
boathook start qa-a --template staging
```

To add a site on another day, run `boathook template login staging --url URL`. The draft starts with the latest saved profile and opens the requested site. To change the template's default entry, pass `--url URL` to `template save`.

If you close your terminal before saving, run `boathook template login staging` on the same machine under the same user to resume. Use `template ls` to find drafts, `template status staging` to see the saved version and pending draft, or `template cancel staging` to discard the draft. Test sessions can use the last saved version while you finish signing in. A new template becomes available after its first save.

To save an ordinary session as a template, run `boathook template save staging --from-session qa-a`. To import an exported Chrome user data directory, use `boathook template save staging --from ./chrome-user-data`. When replacing an existing template from either source, finish or cancel its draft first and pass `--replace`.

## Rename a login template

```bash
boathook template rename staging staging-team
boathook start qa-c --template staging-team
```

Choose an unused name and save or cancel any pending login for the template first. The rename preserves the saved profile and template versions. Start existing sessions by their session names to reuse their own profiles. Use the new template name when creating another session.

## Log in using a configured environment

The `environments` section declares login targets for the `login` command, flows, and multi-role tests. Use variable names for the credentials and supply their values in the environment you use to start the daemon.

~~~json
{
  "environments": {
    "staging": {
      "loginUrl": "https://staging.example.com/login",
      "userEnvVar": "STAGING_USER",
      "passEnvVar": "STAGING_PASS",
      "usernameField": "Email",
      "passwordField": "Password",
      "submitButton": "Sign in",
      "successCondition": { "urlContains": "/dashboard" }
    }
  }
}
~~~

You can use `urlContains`, `urlPattern`, or `elementVisible` as the success condition. Field and button names match the page's accessible labels. Set `SESSION_JSON` to the JSON above. Start the daemon with `BOATHOOK_TRUST_PROJECT_CONFIG=1` for a project whose credentials and login target you control.

~~~bash
BOATHOOK_TRUST_PROJECT_CONFIG=1 boathook start qa --config-json "$SESSION_JSON"
boathook --session qa login --env staging
~~~

## Export authentication state

Use the commands below to save or import cookies and local storage for the active session. The JSON file contains browser credentials. Keep it in a private directory.

~~~bash
boathook --session qa auth-state save /path/to/private/state.json
boathook --session qa auth-state load /path/to/private/state.json
~~~
