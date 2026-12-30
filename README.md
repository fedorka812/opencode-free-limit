<p align="center">
  <img src="assets/banner.svg" alt="OpenCode Free Unlimited" width="100%">
</p>

<p align="center">
  <a href="README.ru.md">Русский</a> · <b>English</b>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.1.0-orange">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="OpenCode Desktop" src="https://img.shields.io/badge/OpenCode-Desktop-6c5ce7">
  <img alt="plugin API" src="https://img.shields.io/badge/plugin%20API-1.22-blue">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey">
</p>

**OpenCode Free Unlimited** is a local plugin for [OpenCode Desktop](https://opencode.ai) that makes free models feel unlimited: when the free quota of the current OpenCode account runs out, the plugin switches to the next signed-in account and continues the conversation in a fresh chat with the context carried over — with one click or fully automatically.

> One plugin folder, no proxy, no external servers, no telemetry. Everything runs inside OpenCode with your own signed-in accounts.

---

## Features

- **One-click reset & continue** — composer pill **OpenCode Free** → *Сбросить лимит и продолжить*, or `/reset-limit [text]`. The plugin rotates the active OpenCode credential, waits for the model catalog to reload, creates a continuation chat `Old title — продолжение HH:MM · account`, copies the dialogue as text, keeps the same model/agent and sends your message there.
- **Auto-reset** — a `retry` hook watches for `provider.free-limit` errors on the `opencode` provider, cancels the useless retry and runs the same flow automatically. The number of chained auto-resets is bounded (defaults to the number of accounts).
- **Account pool** — works with every OpenCode account already signed in. Duplicate credentials of the same account are collapsed; stale logins can be skipped.
- **Add accounts from the UI** — *Добавить аккаунт…* runs the official OpenCode device-code login, opens the browser, copies the code and waits for confirmation. Also available as `/add-account` and as an RPC (`addAccount` / `waitAccount`).
- **Desktop UI inside one folder** — a composer pill, a **Settings → OpenCode Free** page (active account, account list, reset / add / refresh buttons, auto-reset checkbox, full-disable button), a checkbox in **Settings → Plugins**, slash commands and command-palette entries (`mod+alt+r`, `mod+alt+a`).
- **Continuation chat opens itself** — the new chat is focused automatically, with a toast and a system notification.
- **Full on/off switch** — the Desktop plugin switch only hides the UI; this plugin can disable itself completely (UI + server + hooks) by adding `"-opencode-free-limit"` to `plugins` in `opencode.json`, and `scripts/toggle.ps1` brings it back.
- **No network tricks** — quota is per account, not per IP, so no proxy is needed. On load the plugin only removes stale `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` variables from the OpenCode process and leaves the rest of the system alone.
- **Local & transparent** — readable TypeScript sources, human-readable `reset-limit.log`, no data leaves your machine except the normal OpenCode requests.

## How it works

```mermaid
flowchart LR
    A[Free limit hit] -->|retry hook: provider.free-limit| B{Auto-reset on?}
    B -- yes --> C[Activate next OpenCode credential]
    B -- no --> D[/reset-limit or pill button/]
    D --> C
    C --> E[Wait 2.5 s for model catalog]
    E --> F[Collect text transcript]
    F --> G[Create continuation chat + same model/agent]
    G --> H[Send handoff prompt]
```

1. The next valid OAuth credential of the `opencode` integration is chosen (one per account, in the order defined by `settings.json`).
2. `ctx.credential.activate` switches the active account; the plugin waits 2.5 s so the model catalog is refreshed and the first prompt does not hit “Model unavailable”.
3. The current chat is converted into a compact text transcript (user, assistant and compaction messages; tool output is not copied; default cap is 110 000 characters).
4. A new chat is created with the title `«Old title» — продолжение HH:MM · account`, the same model/agent/variant is selected and the transcript plus the user's message is sent there.
5. **The old chat is left untouched.** The free limit is bound server-side to the chat session, so writing anything into the old chat wakes its stuck runner and shows the limit error again. The continuation chat is the way to keep working; the old chat simply stays as history.

## Requirements

- OpenCode **Desktop** with the experimental GUI plugin API **contract 1.22** (tested with OpenCode Desktop 2.x / CLI 2.7.0).
- **Two or more** OpenCode accounts signed in for rotation to have somewhere to switch (one account still works for the UI, add-account flow and the full-disable button).
- Windows PowerShell 5.1+ or PowerShell 7+ only for the optional `scripts/toggle.ps1` helper; the plugin itself is plain TypeScript run by OpenCode.
- Desktop UI labels are currently in Russian.

## Installation

The plugin is a single folder auto-discovered from OpenCode's global plugins directory.

### Option A — clone the repo into the plugins folder

```powershell
# Windows (PowerShell)
git clone https://github.com/fedorka812/opencode-free-limit "$env:USERPROFILE\.config\opencode\plugins\opencode-free-limit"
```

```bash
# macOS / Linux
git clone https://github.com/fedorka812/opencode-free-limit ~/.config/opencode/plugins/opencode-free-limit
```

### Option B — copy the folder manually

Download the repository (or the release ZIP), and copy the `opencode-free-limit` folder to:

| OS | Path |
| --- | --- |
| Windows | `%USERPROFILE%\.config\opencode\plugins\opencode-free-limit` |
| macOS / Linux | `~/.config/opencode/plugins/opencode-free-limit` |

The folder must contain `plugin.toml`, `index.ts` and `init.ts` at its root. You can also run the helper on Windows:

```powershell
.\scripts\install.ps1
```

It copies the plugin files to `%USERPROFILE%\.config\opencode\plugins\opencode-free-limit` and keeps your existing `settings.json`, `auto-reset.json` and log.

### Finish setup

1. Make sure `opencode.json` (in `~/.config/opencode/`) does **not** contain `"-opencode-free-limit"` in `plugins`. No other config change is required — plugins in `~/.config/opencode/plugins/` are loaded automatically.
2. Restart OpenCode Desktop if it was already running, and confirm the trust prompt if Desktop asks to trust the local plugin.
3. Sign in to two or more OpenCode accounts (in OpenCode itself, or with the plugin's *Добавить аккаунт…* button).
4. Open **Settings → OpenCode Free** or click the **OpenCode Free** pill above the chat composer.

### Optional configuration

Copy `settings.example.json` to `settings.json` in the plugin folder and edit it:

```json
{
  "accountOrder": ["first@example.com", "second@example.com"],
  "skipCredentials": ["cred_stale_login_id"],
  "maxTranscriptChars": 110000
}
```

| Field | Type | Description |
| --- | --- | --- |
| `accountOrder` | `string[]` | Preferred rotation order (account labels, e.g. emails). Accounts not listed are appended in OpenCode's order. |
| `skipCredentials` | `string[]` | Credential IDs to ignore (for example an old login of an account that has a newer credential). |
| `maxTranscriptChars` | `number` | Maximum number of characters of chat history carried into the continuation chat. Default `110000`. |
| `maxAutoResetChain` | `number` | How many automatic resets may chain from one chat. Defaults to the number of accounts. |

`auto-reset.json` stores the auto-reset toggle (`{ "enabled": true | false }`, default `true` when the file is absent). `reset-limit.log` is a local plain-text log of plugin actions.

## Usage

| Where | Action |
| --- | --- |
| Composer pill **OpenCode Free** | *Сбросить лимит и продолжить* · *Аккаунты (N)* · *Добавить аккаунт…* · *Авто-сброс: вкл/выкл* · *Настройки и аккаунты…* |
| Slash commands | `/reset-limit [text]` — rotate and continue · `/accounts` — show accounts · `/add-account` — device-code login · `/auto-reset on\|off` — toggle auto-reset |
| Command palette | **OpenCode: сбросить лимит и продолжить** (`mod+alt+r`) · **OpenCode Free: настройки и аккаунты** (`mod+alt+a`) · **OpenCode Free: выключить плагин полностью** |
| Settings | **Settings → OpenCode Free** — full page with account list, buttons, auto-reset and full disable · **Settings → Plugins** checkbox for auto-reset |
| Auto-reset | On a `provider.free-limit` error the plugin switches account and opens the continuation chat automatically, then shows a toast and a system notification |

> **Tip:** keep 3–5 accounts signed in. Free quotas are usually restored after a few hours, so an account that hit its limit earlier in the day becomes available again for the next rotation.

## Disabling the plugin

There are two very different “off” switches:

1. **The switch on Desktop's Plugins screen only turns off the plugin's desktop UI.** Its server part (slash command, RPC, retry hook / auto-reset) keeps running. OpenCode Desktop itself shows a hint about this: *“Switches turn off only a plugin's desktop UI. Add `-<id>` to plugins in your global `opencode.json` to turn off its server part.”*
2. **Full disable (UI + server + hooks)** — use any of these:

   - **From the UI:** *Settings → OpenCode Free → «Выключить плагин полностью…»* (or the palette command **OpenCode Free: выключить плагин полностью**). After confirmation the plugin adds `"-opencode-free-limit"` to the `plugins` array in your global `opencode.json` and unloads itself within a couple of seconds.
   - **From the terminal (Windows):**

     ```powershell
     .\scripts\toggle.ps1 -Off   # disable completely
     .\scripts\toggle.ps1 -On    # enable back
     .\scripts\toggle.ps1        # show current state
     ```

     You can also double-click `scripts\toggle.cmd`. The script edits only the top-level `"plugins"` array of `~/.config/opencode/opencode.json`, preserves formatting and JSONC comments, adds the key if it is missing, validates the result and writes a `opencode.json.bak-toggle-*` backup first.
   - **Manually:** add `"-opencode-free-limit"` to `plugins` in `~/.config/opencode/opencode.json`:

     ```json
     {
       "plugins": ["-opencode-free-limit"]
     }
     ```

     and remove it to enable the plugin again. OpenCode hot-reloads config changes within a few seconds.

While disabled, the plugin's commands, pill, settings page, RPC and auto-reset are gone. Your `settings.json`, `auto-reset.json` and account sign-ins are untouched, so re-enabling restores everything.

### Uninstall

Disable the plugin, then delete the folder `~/.config/opencode/plugins/opencode-free-limit` (and remove `"-opencode-free-limit"` from `opencode.json` if you disabled it from the UI). No other system changes are made.

## Files

| File | Purpose |
| --- | --- |
| `index.ts` | Server half: `/reset-limit` command, RPC `opencode-free-limit` (`accounts`, `status`, `setAutoReset`, `reset`, `addAccount`, `waitAccount`, `disable`), `retry` hook / auto-reset, transcript handoff, credential rotation, proxy-env cleanup, full-disable config edit. |
| `init.ts` | Desktop GUI half: composer pill, Settings page, Settings → Plugins checkbox, slash commands, palette commands, continuation-chat auto-open, toasts and notifications. |
| `plugin.toml` | GUI manifest: `id = "opencode-free-limit"`, contract `1.22`, entry `init.ts`, store `auto-reset`, capability `server-rpc`. |
| `scripts/toggle.ps1`, `toggle.cmd` | Full enable/disable helper for `opencode.json` (Windows). |
| `scripts/install.ps1` | Copies the plugin files into `~/.config/opencode/plugins/opencode-free-limit` (Windows). |
| `settings.example.json` | Example of the optional per-user `settings.json`. |
| `auto-reset.json` | Runtime toggle, created/updated by the plugin (git-ignored). |
| `reset-limit.log` | Local runtime log (git-ignored). |

Runtime files (`settings.json`, `auto-reset.json`, `reset-limit.log`, `*.bak-*`) are git-ignored and never published.

## Troubleshooting

- **A chat still shows the free-limit error after switching.** That chat's session is stuck server-side; keep working in the continuation chat the plugin opened. Don't send new messages into the old chat. Use `/reset-limit` in a fresh chat if you need another continuation.
- **“Model unavailable” right after rotation.** The provider catalog reloads asynchronously; the plugin already waits 2.5 s. If you rotated manually through OpenCode's own UI, wait a moment and send the message again.
- **No accounts in the list.** Sign in to at least one OpenCode account in OpenCode Desktop / CLI, then press *Обновить* or restart OpenCode.
- **The plugin is not visible.** Check that `plugin.toml`, `index.ts` and `init.ts` are in `~/.config/opencode/plugins/opencode-free-limit/`, that `opencode.json` has no `"-opencode-free-limit"` entry, restart Desktop and accept the trust prompt.
- **Stale proxy errors after using an old launcher.** The plugin removes proxy variables inside OpenCode's own process on load; remove proxy assignments from any custom launcher/script so other tools are not affected.
- **Duplicate accounts / an old login keeps getting picked.** Read credential IDs from the plugin's accounts list (or RPC `accounts`) and put stale ones into `skipCredentials` in `settings.json`.

## Privacy and fair use

- Credentials stay in OpenCode's own storage; the plugin only asks OpenCode to activate one of them and never prints, copies or sends tokens anywhere.
- All logs stay local in `reset-limit.log`. No analytics, no external requests, no system-wide network or registry changes.
- The plugin is an unofficial convenience tool, not affiliated with OpenCode. It only rotates between OpenCode accounts that you have signed in yourself and does not bypass quotas — it uses the quota of the next account you own. Free-tier rules and limits may change at any time.

## Contributing

Issues and pull requests are welcome. The code is two TypeScript files with no build step; keep changes small, test with a real OpenCode Desktop installation and update `README.md` / `README.ru.md` when behaviour changes.

## License

[MIT](LICENSE) © 2026 fedorka812
