# multi-codex-state

Manage multiple **Codex CLI** accounts on one machine — archive logins, check live
usage/quota, and switch accounts without going through the browser again.

Built on the same mechanism the Codex CLI itself uses: a single `~/.codex/auth.json`
that Codex reads on each launch, plus the authenticated backend usage endpoint.

## Getting started

### One-line install (macOS / Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/goldshoot0720/MultiCodexState/main/install.sh | bash
```

Options go after `bash -s --`:

```bash
curl -fsSL https://raw.githubusercontent.com/goldshoot0720/MultiCodexState/main/install.sh \
  | bash -s -- --install-dir "$HOME/tools/multicodexstate"
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--install-dir <path>` | `~/.multicodexstate` | Where to install |
| `--repo <owner/name>` | `goldshoot0720/MultiCodexState` | Source repository |
| `--branch <name>` | `main` | Branch or tag to install |
| `--no-link` | off | Skip `npm link`; run via `node bin/multicodexstate.js` |
| `-f`, `--force` | off | Reinstall from scratch |
| `-h`, `--help` | — | Usage |

The same settings work as environment variables (`INSTALL_DIR`, `REPO`,
`BRANCH`, `NO_LINK=1`, `FORCE=1`), which is handy when the script is fetched
from somewhere other than a pipe.

### One-line install (Windows)

PowerShell:

```powershell
irm https://raw.githubusercontent.com/goldshoot0720/MultiCodexState/main/install.ps1 | iex
```

CMD (no PowerShell required):

```cmd
curl -fsSL https://raw.githubusercontent.com/goldshoot0720/MultiCodexState/main/install.cmd -o install.cmd && install.cmd && del install.cmd
```

### What the installers do

All three check for Node 18+, npm and git, download the source to
`~/.multicodexstate` (`%USERPROFILE%\.multicodexstate` on Windows), install
dependencies, register the `MultiCodexState` command globally, and run a smoke
test. Re-running updates in place; pass `--force` / `-Force` to reinstall from
scratch.

Exactly one command name is registered. `package.json` declaring both
`MultiCodexState` and `multicodexstate` would be a trap: on a case-insensitive
filesystem (macOS APFS, Windows NTFS) those are the *same file*, so npm creates
the first symlink and then aborts with `EEXIST` on the second. The installers
therefore judge success by whether the command actually resolves rather than by
npm's exit code.

The PowerShell installer captures native stderr and checks exit codes, so Git
progress and npm diagnostics do not abort Windows PowerShell 5.1. If `npm link`
reports `EEXIST`, it verifies that the existing command runs and targets the
requested installation before accepting it. A failed Git update keeps the
existing installation and reports the error.

> **If `irm` fails with `WebCmdletWebResponseException` / `HttpWebRequest`**
> this is a TLS or proxy problem in your PowerShell session, not with the
> script. Force TLS 1.2 first, then retry:
>
> ```powershell
> [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
> irm https://raw.githubusercontent.com/goldshoot0720/MultiCodexState/main/install.ps1 | iex
> ```
>
> Or use the CMD variant, which uses `curl` and avoids PowerShell's HTTP stack.

### Manual install

```bash
cd D:/CODE/MultiCodexState
npm install              # only dependency is chalk
npm link                 # registers `MultiCodexState` globally
MultiCodexState          # show help
```

Run it in place without linking:

```bash
node bin/multicodexstate.js list          # from the project directory
```

```
MultiCodexState login [name]    # browser login → snapshot to accounts/<name>_auth.json
MultiCodexState logout          # archive auth.json as accounts/<email>_auth.json, then delete it
MultiCodexState logout <name>   # same, but archive under an explicit name
MultiCodexState switch <name>   # copy an archive back into auth.json
MultiCodexState usage           # plan + rate-limit windows + reset time per account
MultiCodexState list --usage    # account table + live quota + reset time + reset credits
MultiCodexState update          # check GitHub and pull the latest version
MultiCodexState where           # print resolved paths
```

## Updating

`MultiCodexState update` resolves the `main` branch to a commit SHA on GitHub,
compares it against the local `HEAD`, and — if they differ — fetches that exact
commit and hard-resets onto it, then re-links the global command.

```
$ MultiCodexState update --check
  Checking for updates…
  repo goldshoot0720/MultiCodexState (main)  ·  ~/.multicodexstate

  ↑ Update available
    local  de8d410
    remote 3f9a2c1

  Run MultiCodexState update to install it.
```

Normal commands also run a **passive** check in the background and print a
one-line nudge when a newer commit exists:

```
  ↑ update available MultiCodexState update  (3f9a2c1)
```

Details worth knowing:

- The check compares **commit SHAs**, not version strings. That mirrors the
  installer's own update path and sidesteps the CDN cache that serves stale
  content for branch-name URLs.
- Resolution tries the GitHub API first and falls back to `git ls-remote`. The
  unauthenticated API allows only 60 requests/hour per IP and is routinely
  exhausted behind shared/NAT addresses, so the git protocol is the reliable
  path.
- Results are cached for 6 hours next to your Codex home
  (`$CODEX_HOME/.multicodexstate-update.json`).
- The check is **best-effort**: no git, no network, or no remote → it stays
  silent and the command you actually ran is unaffected.
- Set `CODEX_NO_UPDATE_CHECK=1` to disable the passive check entirely.

## How it works

### The auth file

Unlike Grok's `auth.json` — which is a map keyed by OAuth scope — Codex's
`~/.codex/auth.json` is a **single flat object** holding exactly one identity:

```jsonc
{
  "auth_mode": "chatgpt",
  "OPENAI_API_KEY": null,
  "tokens": {
    "id_token": "<JWT>",          // profile + plan claims
    "access_token": "<JWT>",      // short-lived bearer token
    "refresh_token": "rt.1.…",
    "account_id": "72925193-0de0-4780-845a-cd6b2da88525"
  },
  "last_refresh": "2026-10-10T07:18:16.564788900Z"
}
```

Because there is only ever one identity per file, an **archive is a byte-for-byte
copy** of this object and `switch` is a plain overwrite — no merging is needed.

The `id_token` payload carries the fields the tool displays:

| Claim | Example | Used for |
| --- | --- | --- |
| `email` | `you@example.com` | the "account" column, archive naming |
| `name` | `HsingFeng Huang` | display name |
| `https://api.openai.com/auth.chatgpt_plan_type` | `free` / `plus` / `pro` | the plan column |
| `https://api.openai.com/auth.chatgpt_account_id` | `72925193-…` | account identity |

### Account backup and restore

In the desktop app, open **More → Export accounts to ZIP…** or **More → Import Codex accounts…**.
The CLI supports the same operations.

```sh
MultiCodexState export "codex-accounts.zip"
MultiCodexState import "codex-accounts.zip"
MultiCodexState import "personal_auth.json"
```

ZIPs work across Windows and macOS. They contain unencrypted sign-in credentials, so keep them private.
Import checks the contents of each account before saving any files. A Grok account, even with the same filename as a Codex account, stops the import with a message directing you to MultiGrokState. Existing account names are skipped. Use `switch` to activate an imported account.
The default accounts directory is `%USERPROFILE%\.codex\accounts` on Windows and `~/.codex/accounts` on macOS.
Run `MultiCodexState where --json` to see the configured path.

To delete local archives, open **More → Delete account archives…**, check the filenames,
then confirm with **Delete selected**. The current Codex session stays signed in.
The CLI accepts one or more exact filenames from the configured archive directory:

```sh
MultiCodexState delete --yes personal_auth.json work_auth.json
```

### `login`

If the official Codex CLI is missing, the first login uses npm to install
`@openai/codex` under `$CODEX_HOME/tools/multicodexstate-cli` (by default
`~/.codex/tools/multicodexstate-cli`) and continues logging in. Future logins
reuse that copy. Set `CODEX_BIN` to use a specific executable.

`MultiCodexState login <name>` shells out to the real `codex login`, which performs the
normal browser OAuth flow and writes `auth.json`. Once it exits cleanly we read
that file and copy it to:

```
~/.codex/accounts/<name>_auth.json
```

No credentials are ever minted by this tool — the Codex CLI owns the flow. We
just archive the result.

### `logout`

Copies the live `auth.json` to `accounts/<email>_auth.json`, **then** deletes
`auth.json`. No email is needed from you — the local part of the account's
address becomes the filename:

| Live account | Archive written |
| --- | --- |
| `goldshoot0720@gmail.com` | `~/.codex/accounts/goldshoot0720_auth.json` |

That is what signs Codex out: with `auth.json` gone the CLI has no session.

- Pass a name (`logout myacct`) to archive under something else.
- If `accounts/<name>_auth.json` already exists it is **left as-is** rather than
  overwritten (the archive on disk may hold newer rotated tokens); pass `-f` /
  `--force` to overwrite.
- If the live session carries no email the file is deleted without an archive
  and the CLI says so.

### `switch`

Reads an archive and writes it straight to `auth.json`, atomically and with
owner-only permissions (`0600`). Codex reads this file per session, so a new
session picks up the account immediately.

### Account identity

`list` and `usage` identify each archive by its **email**, because that is the
field that actually distinguishes two accounts:

```
  #  name            account                           token
──────────────────────────────────────────────────────────────
  ▶  1 work            goldshoot0720@gmail.com  free     ● valid in 7d 17h
     2 personal        someone.else@example.com  plus     ● valid in 3h 12m
```

Column padding counts **CJK glyphs as two cells**, so a name like `鋒兄` does
not push the status column out of alignment.

If an archive has no email the column shows `(no email)` and the row falls back
to the display name or the archive name.

### Usage / quota

```
GET https://chatgpt.com/backend-api/wham/usage
```

Required headers:

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <access_token>` |
| `ChatGPT-Account-Id` | the `account_id` from `auth.json` |
| `Accept` | `application/json` |

This is the authenticated backend the Codex CLI itself uses. It is **not a
documented public API**, so the shape may change without notice.

The response looks like:

```jsonc
{
  "email": "you@example.com",
  "plan_type": "plus",
  "rate_limit": {
    "allowed": true,
    "limit_reached": false,
    "primary_window": {
      "used_percent": 42.5,
      "limit_window_seconds": 18000,      // 5 hours
      "reset_after_seconds": 3600,
      "reset_at": 1794077437              // epoch SECONDS
    },
    "secondary_window": {
      "used_percent": 12,
      "limit_window_seconds": 604800,     // 7 days
      "reset_after_seconds": 86400,
      "reset_at": 1794077437
    }
  },
  "credits": { "has_credits": false, "unlimited": false, "balance": null },
  "rate_limit_reset_credits": { "available_count": 1, "applicable_available_count": 1 }
}
```

Two details worth knowing:

- **Windows are labelled by duration, not by position.** Paid plans ship a
  5-hour `primary_window` and a 7-day `secondary_window`; the free plan ships a
  single 30-day window and a `null` secondary. `windowLabel()` reads
  `limit_window_seconds`, so the labels stay correct across plans.
- **`reset_at` is epoch seconds**, while `auth.json` stores `last_refresh` as
  an RFC 3339 string with nanosecond precision. `parseInstant()` accepts both
  (plus `reset_after_seconds` as a fallback) and returns `null` on anything
  unparseable, so a malformed value degrades to a missing line rather than
  `Invalid Date` leaking into the UI.

#### Reset time

`list --usage` (or `list -u`) shows each account's reported windows from
shortest to longest, such as `[5h]` followed by `[weekly]`. Each has its own
usage percentage and reset time. Available reset credits appear below the
windows, for example `1 reset credit(s)`. A reported count of zero is
shown as `0 reset credit(s)`; the line is omitted when the backend does not
report a count or any other credits information.

When the count is positive, the CLI also reads
`GET /backend-api/wham/rate-limit-reset-credits` for that account. It lists
the local expiry time of each available reset, earliest first. This lookup
never redeems a credit. If details are unavailable, the count and window
readings still appear.

Every window prints when it rolls over, rendered in **your local timezone**:

```
  work you@example.com
    plan plus
    5h      ━━━━──────────────── 20.0%
            80.0% remaining
            Resets: October 18, 21:37, 2026 (in 6d 2h)
    weekly  ━━──────────────────  6.0%
            94.0% remaining
            Resets: November 1, 08:00, 2026 (in 19d 13h)
```

The parenthesised countdown turns yellow inside one day and red once the reset
is due. `daysUntil()` **floors** rather than rounds up, so a `6d 2h` countdown
reads as `6d` and never disagrees with the countdown beside it.

### Token refresh

Access tokens are short-lived. A stale one returns **HTTP 401/403**, at which
point the tool refreshes once and retries:

```
POST https://auth.openai.com/oauth/token
{ "client_id": "app_EMoamEEZ73f0CkXaXp7hrann",
  "grant_type": "refresh_token",
  "refresh_token": "rt.1.…",
  "scope": "openid profile email" }
```

The endpoint takes JSON; a `400`/`415` is retried once as
`application/x-www-form-urlencoded` for deployments that only accept form
encoding. The refreshed `access_token` / `refresh_token` / `id_token` are
merged back into the stored credential, preserving `account_id`.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_HOME` | `~/.codex` | Codex CLI home; `auth.json` lives here |
| `CODEX_STATE_HOME` | `$CODEX_HOME` | Where `accounts/` is stored |
| `CODEX_BIN` | auto-detected | Path to the `codex` executable |
| `MULTICODEXSTATE_THEME` | `cyber` | CLI accent palette. Choose `cyber`, `aurora`, `synth`, or `matrix`. |
| `CODEX_NO_UPDATE_CHECK` | unset | Set to `1` to disable the background update check |
| `CODEX_USAGE_URL` | Codex backend | Override the usage endpoint (used by the test harness) |
| `CODEX_REFRESH_TOKEN_URL_OVERRIDE` | `auth.openai.com` | Override the token-refresh endpoint (honoured by the CLI too) |

## Layout

```
bin/multicodexstate.js  CLI entry point (the file name is internal; the command is MultiCodexState)
src/paths.js       path resolution + name sanitising
src/accounts.js    auth.json parsing, archive read/write, JWT decode
src/usage.js       usage endpoint, token refresh, response normalisation
src/commands.js    login / logout / switch implementations
src/version.js     update checking (local HEAD vs GitHub SHA, TTL cache)
src/cli.js         chalk rendering + command dispatch, --json output
test/run.js        local test harness (mock API + isolated CODEX_HOME)
gui/               Avalonia desktop front-end (see Desktop GUI)
install.ps1        PowerShell installer (irm ... | iex)
install.cmd        CMD installer (curl -o ... && ... && del)
install.sh         macOS / Linux installer (curl ... | bash)
```

## Uninstall

macOS / Linux:

```bash
npm unlink -g multi-codex-state          # remove the global command
rm -rf ~/.multicodexstate
```

Windows:

```powershell
npm unlink -g multi-codex-state          # remove the global command
Remove-Item -Recurse -Force "$env:USERPROFILE\.multicodexstate"
```

Your archived accounts under `~/.codex/accounts/` are left alone — delete them
manually if you want them gone.

## Local testing

The harness never touches your real `~/.codex`. It creates a throwaway
`CODEX_HOME`, seeds fake accounts, and points the code at a local mock server
that reproduces the Codex usage endpoint — including the **401 → refresh → 200**
flow.

The mock URL is injected through `CODEX_USAGE_URL` /
`CODEX_REFRESH_TOKEN_URL_OVERRIDE`, so **`src/usage.js` is never rewritten on
disk**. (An earlier generation of this tool patched the file in place and
restored it in a `finally` block; a killed run left the real CLI pointing at a
dead localhost port. Section 9 of the suite guards against that regression.)

```bash
npm test              # run all 155 checks
node test/run.js --keep   # keep the sandbox for manual poking
```

Windows installer regression checks run offline with temporary command fixtures:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File test/install-powershell.ps1
pwsh -NoProfile -File test/install-powershell.ps1
```

Covered: path sanitising and traversal containment, JWT/identity/plan parsing,
timestamp parsing (epoch seconds, epoch ms, RFC 3339, numeric strings,
malformed input), window labelling, payload normalisation (including the free
plan's `null` secondary window), the live fetch path, token rotation
persistence, archive read/write, logout (archives the live session under its
email, removes `auth.json` and `auth.json.lock`, keeps existing archives,
`-f` force-overwrite), switch, unknown-account errors, the `--json` contracts
below, source-file integrity, and version helpers exercised in isolated
temporary repos.

## Desktop GUI (Avalonia)

A cross-platform desktop front-end lives in `gui/`. It shells out to the CLI
(`list --json` / `usage --json`) rather than re-implementing token handling, so
there is exactly one source of truth for auth and quota logic.

![Desktop dashboard showing usage and reset times for sample accounts](gui/desktop-preview.png)

### Run it

On Apple Silicon Macs, unzip the release and double-click `MultiCodexState.app`
in Finder. It includes the GUI, matching MultiCodexState CLI and Node runtime,
and reads your existing local archives. The update commands still manage the
separately installed CLI checkout. Replace the app bundle to update the GUI
and its bundled CLI.

Building the app requires .NET SDK 8.0+, Node and npm. The packaging script
downloads and verifies the arm64 Node distribution matching the build host's
Node version.

```bash
gui/macos/package-single.sh /tmp/multicodexstate-release
```

```cmd
gui\run.cmd
```

The first run builds the project (requires the **.NET SDK 8.0+**) and then
launches the window. To build manually instead:

```bash
cd gui/MultiCodexStateGui
dotnet build -c Release
```

### Using the dashboard

- The banner shows the active account, usage rings, the total available resets and the earliest known expiry across accounts.
- Both the banner and account rows show the countdown and local reset date and time (`MM/DD HH:mm`, 24-hour clock) for each reported window, including 5-hour and weekly usage. Hover over the time or expand the row for the full year.
- **Reset credits** shows each account's next expiry in local time. Hover over the count or expand the row to see every known expiry with its year and UTC offset. If the count is positive but dates are missing, the row shows **Expiry unavailable**.
- Compare usage by row. A monthly plan uses one full-width bar. Plans with 5-hour and weekly limits show both bars side by side. Accounts with no reported cap show a note. Expand a row to see remaining percentages, exact local reset times, credits and any reported model usage.
- Press **⌘F** on macOS or **Ctrl+F** on Windows and Linux to search by archive name, display name, email or plan. **Esc** clears the focused search field or closes **Paths**. **Alerts** includes token warnings, quota errors and reached limits.
- Choose **Remaining quota** in the sort menu to keep the active account first and rank the others by their lowest remaining percentage across windows.
- **Switch** activates an archive. **Sign in** starts Codex login. The **…** menu contains sign-out, import, export, archive deletion, updates and accent colors. **Paths** shows the local paths used by the CLI.
- Countdowns, expiry warnings and filter counts update locally every minute and when the window becomes active. **Refresh** fetches new usage readings. If a login is renewed, the CLI also reports the new expiry so the dashboard updates in the same pass.

Run the desktop smoke checks with simulated accounts from the repository root. They use Avalonia's headless renderer and a test CLI.

```bash
dotnet run --project gui/DashboardSmoke -c Release
```

### Machine-readable output

The GUI consumes three `--json` modes. They are stable enough to script
against, and with `--json` stdout carries the document **and nothing else** —
no colour, no banners, and the background update notice is suppressed so it
can never corrupt the payload.

| Command | Output |
| --- | --- |
| `list --json` | array of `{name, archiveFileName, email, displayName, plan, status, expiresAt, isActive, error}`; `expiresAt` is epoch ms. Stays offline — it never fetches usage. |
| `usage --json` | array of `{name, email, planType, ok, error, limitReached, noCapReported, windows[], credits, resetCredits, resetCreditExpiries[], modelUsage}` |
| `where --json` | `{authJson, accountsDir, codexBinary}` |

`windows[]` entries are `{key, label, windowSeconds, usedPercent,
remainingPercent, resetAt}`, where `label` is derived from the window duration
(`5h` / `weekly` / `monthly`) and `resetAt` is epoch ms. A failed fetch is
reported as `ok: false` plus an `error` string on that row rather than a
missing row, so callers can show the failure next to the account.

`resetCreditExpiries` contains the known future expiries of available credits
in ascending epoch milliseconds. It can be empty even when `resetCredits` is
positive. Login expiry and window reset times are independent of these dates.

When a usage request renews the archived login, that row also contains
`status` and `expiresAt` in the same format as `list --json`. Clients can
keep the list values when those optional fields are absent.

## Security

- Archives and `auth.json` are written `0600` and atomically (temp + rename).
- Account names are sanitised, so a name can never escape the archive directory.
- Tokens are equivalent to full account access — keep `$HOME` private, never
  commit `~/.codex/accounts/`.

## Notes

- Quota requests use `chatgpt.com/backend-api/wham/usage` and
  `chatgpt.com/backend-api/wham/rate-limit-reset-credits`. Token renewal uses
  `auth.openai.com`.
- The `--usage` flag refreshes tokens for every listed account, which will
  rotate their `refresh_token`s in the archive.
- `wham/usage` is an internal endpoint, not a documented public API. If OpenAI
  changes it, `usage` degrades to a per-account error line rather than crashing.
