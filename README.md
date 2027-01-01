<p align="center">
  <img src="assets/banner.svg" alt="OpenCode Free Unlimited" width="100%">
</p>

<p align="center">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/English-2f81f7?style=flat-square"></a>
  <a href="README.ru.md"><img alt="Русский" src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-555?style=flat-square"></a>
  <a href="README.de.md"><img alt="Deutsch" src="https://img.shields.io/badge/Deutsch-555?style=flat-square"></a>
  <a href="README.es.md"><img alt="Español" src="https://img.shields.io/badge/Espa%C3%B1ol-555?style=flat-square"></a>
  <a href="README.zh.md"><img alt="中文" src="https://img.shields.io/badge/%E4%B8%AD%E6%96%87-555?style=flat-square"></a>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-2.9.0-orange">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="OpenCode Desktop" src="https://img.shields.io/badge/OpenCode-Desktop-6c5ce7">
  <img alt="plugin API" src="https://img.shields.io/badge/plugin%20API-1.22-blue">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey">
</p>

**OpenCode Free Unlimited** is a local plugin for [OpenCode Desktop](https://opencode.ai) that makes free models feel unlimited: when the free quota of the current OpenCode account runs out, the plugin switches to the next signed-in account and **continues right in the same chat** — or, if single-chat continuation is turned off or does not succeed, in a fresh continuation chat with a compact handoff brief. One click or fully automatic.

> One plugin folder, no proxy, no external servers, no telemetry. Everything runs inside OpenCode with your own signed-in accounts.

---

## Features

- **Single-chat mode (default, v2.3)** — no more jumping to a new chat on every reset. The gateway ties the free limit to the session affinity headers (`x-opencode-session` / `x-session-affinity`), which OpenCode derives from the session ID. On a free limit the plugin rotates the account, assigns that chat a fresh native-format session affinity through the `model.request` hook, and lets OpenCode retry the very same request — same chat, same message, same history. Verified live: a chat that was getting `429 FreeUsageLimitError` answered on the next attempt with the same account, and an automatic retry after a forced limit finished in ~6 s in the same chat with a new account. Up to 3 same-chat retries per burst. If every account is cooling, the plugin never opens a new chat in single-chat mode: it shows a dialog with the nearest reset time and an **Add account…** button (plus **Try again** when the retries are exhausted). The continuation-chat handoff is used only with `singleChat: false`.
- **Smart cooldown tracker** — every free-limit hit is recorded per account (`state.json`). The cooldown end is chosen from the most trustworthy source available: (1) a reset time named in the error itself — OpenCode Console's `resetsAt` field ("OpenCode Console names it `resetsAt` in every protocol's error envelope") or message text like "You've used today's free messages. They reset at 21:00." (also `5:30 AM · 10/29/2026`, `Oct 28, 2026, 8:00 PM`, `in 2 hours`); (2) a clock-only reset time remembered for that account (its daily reset time-of-day); (3) the account's learned recovery window — the real time between a limit and its next successful answer (≤1 h → 2 h, 2–4 h → 4 h, 5–11 h → 12 h, 12–23 h → 18 h, 24 h+ → 24 h); (4) the configured `cooldownMinutes` estimate (default 8 h). The gateway's `retryAfter` is jittered on purpose (OpenCode's own `free_limit.rs`: "OpenCode Console jitters a free-tier refusal's retry-after on purpose, so it is no reset time"), so it is never used. Rotation prefers accounts whose window has passed and skips recently limited ones; if every account is cooling, the one whose window ends soonest is picked. Cooldowns show up in the account list (⏳ + time left + the source) and are cleared as soon as the account answers successfully. A plain free limit is the daily quota: its first window ends at the next 00:00 UTC (OpenCode Console meters use midnight UTC). If the account is still limited after that, the next check is the original limit + 24 h, then a one-day quarantine. Repeated 429s for an account that is already cooling never move the window. Duplicate logins of one account are collapsed to the freshest credential.
- **Per-account usage report (`/usage`)** — reads the local OpenCode DB read-only and shows messages, input/output/reasoning tokens, cache reads, free-limit hits, last activity and the current cooldown for every account, plus 24 h / 5 h totals.
- **Quick account switch** — *Сменить аккаунт* / `/rotate-account` / RPC `rotate` rotates the credential and (in single-chat mode) refreshes the chat's session affinity without creating a new chat or sending a message — useful even before the limit hits.
- **Account add/remove in Settings** — the accounts section has an **Add account** row (device-code login) and a **Remove** button on every account with confirmation. Remove deletes all duplicate OAuth logins of that account, activates another account first if the removed one was active, and clears its cooldown/affinity. The cooldown and handoff selects are also anchored correctly (no more menus opening at the top).
- **Context indicator** — the composer pill shows context usage (`OpenCode Free · 50%`). Brief preview (*Показать конспект* / *Скопировать конспект* in the pill menu and **Settings → OpenCode Free**) belongs to the fallback new-chat flow and is hidden while **Continue in this chat** is on (default); it appears only when single-chat continuation is turned off. The brief itself is still generated automatically if the fallback new chat is ever opened.
- **Localization (EN / RU / DE / ES / ZH) + TUI part** — GUI strings live in `locales/*.json` and are bundled into `i18n.ts`; pick the plugin language in **Settings → OpenCode Free → Plugin language** (`auto` follows the OpenCode interface language, or fix it to English, Русский, Deutsch, Español, 中文). `tui.tsx` adds a terminal-UI half: `/rotate-account`, `/accounts`, `/auto-reset [on|off]`, `/limit-status` and a footer context indicator (`OC Free · 8 330 (4%)`).
- **One-click reset & continue** — composer pill **OpenCode Free** → *Сбросить лимит и продолжить*, or `/reset-limit [text]`. In single-chat mode it rotates the account, refreshes the session affinity and wakes the current chat (synthetic "continue" message or your text). With `singleChat: false` it creates a continuation chat `Old title — продолжение HH:MM · account` with the handoff brief, keeping the same model/agent.
- **Smart fixed-size handoff instead of a context bomb** (fallback / `singleChat: false`) — the continuation chat gets a compact brief (goal, state/summary, latest turns, touched files, `git status`) stored as a session instruction block `<context key="opencode-free-limit.handoff">`, not the whole chat history as one giant user message. The brief does not grow from reset to reset: a chain of 6 resets stays at the same size (~14 000 chars / ~4.4k tokens in the test). Size and git inclusion are configurable in **Settings → OpenCode Free** (fallback section, shown only when single-chat continuation is turned off).
- **Auto-reset** — a `retry` hook watches for `provider.free-limit` errors on the `opencode` provider. In single-chat mode it rotates the account, gives the chat a fresh session affinity and asks OpenCode to retry the same request after the model catalog settles; if every account is cooling or the retries are exhausted it publishes a notice dialog with the nearest reset and **Add account…** / **Try again** actions instead of silently opening a new chat; the continuation chat remains the explicit `singleChat: false` flow. The number of chained retries/resets is bounded.
- **Account pool** — works with every OpenCode account already signed in. Duplicate credentials of the same account are collapsed; stale logins can be skipped.
- **No surprise new chat when everything is cooling** — in single-chat mode a limit with no ready accounts stops with a clear dialog instead of a handoff: it shows how many accounts are cooling, the nearest reset time and the account it belongs to, and offers **Add account…** (plus **Try again** after retry exhaustion). New accounts are checked for duplicates after sign-in: the previous active account is restored and the duplicate credential is removed.
- **Add accounts from the UI** — *Добавить аккаунт…* runs the official OpenCode device-code login, opens the browser, copies the code and waits for confirmation. Also available as `/add-account` and as an RPC (`addAccount` / `waitAccount`). Logging in an account that is already in the list is detected after sign-in: the previous active account is restored and the duplicate credential is removed (an info toast explains it).
- **Desktop UI inside one folder** — a composer pill, a **Settings → OpenCode Free** page (active account, a ready / cooling / nearest-reset summary, cooldown-aware account list, reset / switch / add / refresh buttons, auto-reset checkbox, single-chat and cooldown settings, system-notifications toggle, plugin-language selector (Auto / English / Русский / Deutsch / Español / 中文), fallback brief settings/preview only when single-chat continuation is off, full-disable button), slash commands and command-palette entries (`mod+alt+r`, `mod+alt+a`). Auto-reset is configured here, in the pill menu or via `/auto-reset on|off` — there is no duplicate row in **Settings → Plugins**.
- **Continuation chat opens itself** (when one is created) — the new chat is focused automatically, with a toast and a system notification.
- **Full on/off switch** — the Desktop plugin switch only hides the UI; this plugin can disable itself completely (UI + server + hooks) by adding `"-opencode-free-limit"` to `plugins` in `opencode.json`, and `scripts/toggle.ps1` brings it back.
- **No network tricks, proxy-friendly** — quota is per account, not per IP, so the free gateway itself needs no proxy. The plugin never strips or changes `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`: other providers that need a local proxy keep working. On load it only makes sure `NO_PROXY` includes `127.0.0.1,localhost,::1` so OpenCode's own local service calls bypass the proxy.
- **Local & transparent** — readable TypeScript sources, human-readable `reset-limit.log`, no data leaves your machine except the normal OpenCode requests.

## How it works

```mermaid
flowchart LR
    A[Free limit hit<br/>provider.free-limit] --> B{Auto-reset on?}
    B -- yes --> C[Mark account cooling + activate next credential]
    B -- no --> D[/reset-limit or pill button/]
    D --> C
    C --> E{Single-chat mode?}
    E -- yes --> F[Fresh native session affinity<br/>model.request hook rewrites 4 headers]
    F --> G[Retry the same request in the same chat]
    G -- no ready accounts / retries exhausted --> N[Notice dialog: nearest reset + Add account / Try again]
    E -- no --> H
    H --> I[Build compact handoff brief]
    I --> J[Create continuation chat + same model/agent<br/>store brief as context block + send prompt]
```

1. The limit is recorded in the cooldown tracker (reset time from the error, else the account's daily reset time, else its learned recovery window, else the estimate) and the next valid OAuth credential of the `opencode` integration is chosen (one per account, in the order defined by `settings.json`), preferring accounts whose cooldown window has passed.
2. `ctx.credential.activate` switches the active account; the plugin waits ~2.5 s so the model catalog is refreshed and the request does not hit “Model unavailable”.
3. **Single-chat path (default).** The plugin generates a fresh native-format session ID (`ses_` + 12 hex timestamp + 14 base62 chars, same shape as OpenCode's own IDs), stores it in `state.json` keyed by the chat's original affinity, and the `model.request` hook rewrites `x-opencode-session`, `x-session-affinity`, `X-Session-Id` and `x-opencode-session-id` for every request of that chat (including children/forks). The gateway treats the chat as a new session, so the limit no longer applies. In auto mode the `retry` hook returns `{ retry: true, delay: 3000 }` and OpenCode re-runs the same model call — no new chat, no handoff. The `http.response` hook clears the cooldown and the retry counter as soon as the account answers.
4. **Fallback (new chat with a brief).** A compact handoff brief is assembled from the source chat (budget 4 000–110 000 chars, default 24 000):
   - **Goal and key context** — the previous brief's goal, or `## Objective` from OpenCode's latest compaction summary, or the last user request in an uncompacted chat;
   - **State of work** — the compaction summary with its head and tail kept (Current Work / Next Move live there), or the previous brief's state for a chained continuation;
   - **Latest messages** — the newest user/assistant text replies (and turns after the last compaction), clipped to fill the remaining budget, oldest dropped first; tool output and reasoning are never copied;
   - **Files touched** — the working set of file paths from tool calls (project-relative);
   - **Working copy** — `git status --short --branch` and `git diff --stat` of the session directory (optional).
5. The brief is stored as the session instruction entry `opencode-free-limit.handoff` (rendered as `<context key="opencode-free-limit.handoff">`) and a copy is written to `last-handoff.md` next to the plugin. The new chat is created with the title `«Old title» — продолжение HH:MM · account`, the same model/agent/variant is selected, and a short prompt is sent there: your message, or "continue from where we stopped" — the brief is **not** duplicated into the user message.
6. **With single-chat mode off** the old chat is left untouched: the limit is bound server-side to its affinity, so writing into it shows the limit error again — the continuation chat is the way to keep working. With single-chat mode on the chat itself is un-stuck by the fresh affinity, so the old `stuck chat` workaround is no longer needed.

### Why the context no longer explodes

| | Old (v2.0–2.1) | New (v2.2) |
| --- | --- | --- |
| Where the history goes | One huge user message | Session instruction block (system context) |
| Size per reset | Up to 110 000 chars, copied in full every time | Fixed budget, default 24 000 chars (~7.5k tokens), typical brief 12–17k chars |
| Chained resets | Each continuation carries the previous text again → grows | Brief is rebuilt: goal + state + latest turns within the same budget → stable |
| Old history | All text turns (assistant replies only, tool output excluded) | Compaction summary (head+tail) or previous brief + latest turns; tool output still excluded |
| Files / repo state | Not included | Touched files list + `git status` / `git diff --stat` |
| What the model can always do | — | Re-read files on disk or ask the user when details are missing |

**Field note (01.01.2027):** a heavy parallel burst burned ~1.5–2.1M tokens per account; `200014let@list.ru` recovered 23.6 h after its limit and burned its quota again in ~40 min. The daily-UTC window waits for 00:00 UTC; a failed midnight probe falls back to the original limit + 24 h.

## Requirements

- OpenCode **Desktop** with the experimental GUI plugin API **contract 1.22** (tested with OpenCode Desktop 2.x / CLI 2.7.0). The TUI part (`tui.tsx`) needs a CLI version with `@opencode/plugin/tui` support (2.7.0+).
- **Two or more** OpenCode accounts signed in for rotation to have somewhere to switch (one account still works for the UI, add-account flow and the full-disable button).
- Windows PowerShell 5.1+ or PowerShell 7+ only for the optional `scripts/toggle.ps1` helper; the plugin itself is plain TypeScript run by OpenCode.
- Desktop UI labels follow the interface language: English and Russian catalogs are included.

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

The folder must contain `plugin.toml`, `index.ts` and `init.ts` at its root (`tui.tsx` and `locales/` are optional extras picked up automatically). You can also run the helper on Windows:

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
  "cooldownMode": "smart",
  "handoffBudgetChars": 24000,
  "includeGitStatus": true
}
```

| Field | Type | Description |
| --- | --- | --- |
| `accountOrder` | `string[]` | Preferred rotation order (account labels, e.g. emails). Accounts not listed are appended in OpenCode's order. |
| `skipCredentials` | `string[]` | Credential IDs to ignore (for example an old login of an account that has a newer credential). |
| `singleChat` | `boolean` | Continue in the same chat on a free limit: rotate the account, fresh native session affinity, retry the request. If every account is cooling, a notice dialog offers the nearest reset and adding an account. Default `true`. Set `false` for the v2.2 new-chat-with-brief flow only. |
| `notifyOnReset` | `boolean` | Show a system notification when the plugin continues after a reset. Default `true`. Also editable in **Settings → OpenCode Free → System notifications**. |
| `language` | `string` | Plugin GUI language: `auto` (follow OpenCode), `en`, `ru`, `de`, `es`, `zh`. Default `auto`. Also editable in **Settings → OpenCode Free → Plugin language**. |
| `cooldownMode` | `"smart" \| "learned" \| "estimate" \| "off"` | How the cooldown end is chosen. `smart` (default): reset time from the error (resetsAt / message text) → account's daily reset time → learned recovery window → estimate. `learned`: explicit reset times from errors + learned recovery window + estimate, without reusing a remembered daily time (no daily guess). `estimate`: fixed `cooldownMinutes` only. `off`: don't track. Also editable in **Settings → OpenCode Free → Account cooldown mode**. |
| `cooldownMinutes` | `number` | Fallback cooldown estimate in minutes (max 1440). Default `480` (8 h). Used only when no reset time / learned window is known. `0` = no fallback estimate. |
| `handoffBudgetChars` | `number` | Upper bound for the handoff brief in characters (4 000–110 000). Default `24000`. Also editable in **Settings → OpenCode Free → Brief size** (shown only when single-chat continuation is turned off). |
| `includeGitStatus` | `boolean` | Include `git status --short --branch` and `git diff --stat` of the session directory into the brief. Default `true`. |
| `maxAutoResetChain` | `number` | Upper bound for chained automatic resets/retries (same-chat retries are also capped at 3 per burst). Defaults to the number of accounts. |

`settings.json` is optional — the plugin works with defaults and writes the file when you change options in the UI. `auto-reset.json` stores the auto-reset toggle (`{ "enabled": true | false }`, default `true` when the file is absent). `state.json` stores the runtime cooldowns and per-chat affinity overrides. `reset-limit.log` is a local plain-text log of plugin actions, `last-handoff.md` is a copy of the last brief that was handed over.

## Usage

| Where | Action |
| --- | --- |
| Composer pill **OpenCode Free · NN%** | Context usage as a label · *Сбросить лимит и продолжить* (same chat; a new chat with a brief only as a fallback) · *Сменить аккаунт* (no new chat) · context line · (*Показать конспект* / *Скопировать конспект* only when single-chat continuation is off) · *Аккаунты (N)* (with cooldown times) · *Добавить аккаунт…* · *Авто-сброс: вкл/выкл* · *Настройки и аккаунты…* |
| Slash commands (GUI) | `/reset-limit [text]` — rotate and continue · `/rotate-account` — switch account only · `/accounts` — accounts + cooldowns · `/usage` — per-account token/message report · `/add-account` — device-code login · `/auto-reset on\|off` — toggle auto-reset |
| TUI (`tui.tsx`) | `/rotate-account` · `/accounts` · `/auto-reset [on\|off]` · `/limit-status` · footer indicator `OC Free · tokens (NN%)` |
| Command palette | **OpenCode: сбросить лимит и продолжить** (`mod+alt+r`) · **OpenCode Free: настройки и аккаунты** (`mod+alt+a`) · **OpenCode Free: выключить плагин полностью** |
| Settings | **Settings → OpenCode Free** — status with a ready / cooling / nearest-reset summary line, active account, cooldown-aware account list (time left + source of the cooldown time), buttons (reset / switch / add / refresh), **Interface language** (Auto / English / Русский / Deutsch / Español / 中文), **Continue on a limit** (single-chat toggle, cooldown mode, fallback cooldown estimate, **System notifications**), **Fallback: new chat with a brief** + **Latest brief** (shown only when single-chat continuation is turned off; a hint explains it is only a fallback), full disable. Auto-reset lives here (checkbox), in the pill menu and `/auto-reset` — no separate row in **Settings → Plugins** |
| Auto-reset | On a `provider.free-limit` error the plugin rotates the account, gives the chat a fresh session affinity and retries the same request in the same chat. If no account is ready it shows the all-cooling notice (nearest reset + **Add account…**), and after retry exhaustion the notice offers **Try again**. A toast and an optional system notification report the result; no new chat is opened in single-chat mode |
| All accounts cooling | A dialog shows how many accounts are cooling, the nearest reset time and its account, and an **Add account…** button; **Try again** appears when the retries are exhausted. The continuation-chat handoff is only used with `singleChat: false` |

> **Tip:** keep 3–5 accounts signed in. Free quotas are usually restored after a few hours, so an account that hit its limit earlier in the day shows up as ready again for the next rotation.

### Single-chat mode and the gateway

OpenCode sends the chat's affinity in four headers (`x-opencode-session`, `x-session-affinity`, `X-Session-Id` = affinity, `x-opencode-session-id` = session ID) and the free-limit gateway keys its quota on them. Only values shaped like real OpenCode session IDs are accepted as fresh affinities (a random `ses_…` string is rejected with the same 429), so the plugin generates IDs with the native format (`ses_` + 12 hex chars of the complemented millisecond timestamp + 14 base62 random chars). The override is applied by the `model.request` hook for the `opencode` provider to every request of that chat and its children/forks; it is stored in `state.json`, survives restarts and is refreshed on each rotation. If a gateway change stops honoring the override, single-chat mode shows the notice dialog (nearest reset / **Add account…**) instead of silently opening a new chat; the continuation-chat handoff remains only for `singleChat: false`.

## Localization

The Desktop GUI ships bundled catalogs in `i18n.ts` (generated from `locales/*.json`) and has its own selector in **Settings → OpenCode Free → Plugin language**: `Auto` follows the OpenCode interface language, or you can pin English, Русский, Deutsch, Español or 中文. Missing keys fall back to English. The TUI half keeps choosing Russian for `ru*` locales (`LANG` / `LC_ALL` / system locale) and English otherwise. To add a language, copy `locales/en.json` to `locales/<id>.json`, translate the values, add its label in `scripts/build-i18n.mjs` and run `node scripts/build-i18n.mjs` (CI verifies all catalogs stay in sync and `i18n.ts` is up to date).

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
| `index.ts` | Server half: `/reset-limit` command, RPC `opencode-free-limit` (`accounts`, `status`, `ackNotice`, `setAutoReset`, `getSettings`, `setSettings`, `reset`, `rotate`, `brief`, `context`, `addAccount`, `waitAccount`, `disable`), `retry` / `model.request` / `http.response` hooks, single-chat session-affinity override, cooldown tracker, all-cooling / retry-limit notices + RPC event, duplicate-account rollback on sign-in, smart handoff brief + instruction entry, credential rotation, local `NO_PROXY` guard (proxy settings are left untouched), full-disable config edit. |
| `usage.ts` | Read-only per-account usage report from the local OpenCode DB: messages, tokens, cache reads, limits, last activity, 24 h / 5 h totals. Used by the `usage` RPC and `/usage`. |
| `cooldown.ts` | Pure cooldown logic: reset-time parsing from the error (`resetsAt` field, "resets at …" texts in several date/time formats, relative "in N hours"), daily reset time-of-day, learned recovery windows and the cooldown decision modes. Unit-tested by `scripts/test-cooldown.ts`. |
| `init.ts` | Desktop GUI half (localized): composer pill with context indicator (brief actions only in fallback mode), all-cooling / retry notice dialog with **Add account…** and **Try again**, Settings page (accounts with cooldowns, ready / cooling / nearest-reset summary, single-chat and cooldown settings, system-notifications toggle, fallback brief settings/preview only when single-chat is off, full disable), slash commands, palette commands, continuation-chat auto-open, toasts and optional notifications. No extra Settings → Plugins row. |
| `tui.tsx` | Terminal UI half: `/rotate-account`, `/accounts`, `/auto-reset [on\|off]`, `/limit-status` and a footer context indicator. Loads automatically for local plugins (`tui.tsx` at the folder root). |
| `locales/*.json` | Translation catalogs: en, ru, de, es, zh (same keys and placeholders, checked by CI). |
| `i18n.ts` | Generated bundle of all catalogs + language list for the in-plugin language selector (`node scripts/build-i18n.mjs`, verified in CI). |
| `scripts/build-i18n.mjs` | Builds `i18n.ts` from `locales/*.json`; `--check` verifies it is up to date. |
| `plugin.toml` | GUI manifest: `id = "opencode-free-limit"`, contract `1.22`, entry `init.ts`, store `auto-reset`, capability `server-rpc`. |
| `scripts/toggle.ps1`, `toggle.cmd` | Full enable/disable helper for `opencode.json` (Windows). |
| `scripts/install.ps1` | Copies the plugin files into `~/.config/opencode/plugins/opencode-free-limit` (Windows). |
| `settings.example.json` | Example of the optional per-user `settings.json`. |
| `scripts/test-cooldown.ts` | Unit tests for `cooldown.ts` (`bun scripts/test-cooldown.ts` or `node scripts/test-cooldown.ts`), run in CI. |
| `auto-reset.json` | Runtime toggle, created/updated by the plugin (git-ignored). |
| `state.json` | Runtime state: per-account cooldowns and per-chat session-affinity overrides (git-ignored). |
| `last-handoff.md` | Copy of the last handoff brief written into a continuation chat (git-ignored) — inspect it to see exactly what was transferred. |
| `reset-limit.log` | Local runtime log (git-ignored). |

Runtime files (`settings.json`, `auto-reset.json`, `state.json`, `reset-limit.log`, `last-handoff.md`, `*.bak-*`) are git-ignored and never published.

## Troubleshooting

- **A chat still shows the free-limit error after switching.** With single-chat mode on (default) press *Сбросить лимит и продолжить* / `/reset-limit` in that chat: the plugin rotates the account and gives the chat a fresh gateway session affinity so it continues in place. If you turned single-chat mode off, keep working in the continuation chat the plugin opened and don't send new messages into the old chat.
- **The same chat keeps hitting the limit after rotation.** Up to 3 same-chat retries are made. If no account is ready, the plugin shows the all-cooling notice with the nearest reset and **Add account…** instead of opening a new chat; after retry exhaustion the notice offers **Try again**. Check `reset-limit.log` for `same-chat retry scheduled` / `same-chat retry limit reached` / `notice published` lines; all accounts may be cooling or the gateway may have changed its affinity handling.
- **An account is skipped by rotation.** It is cooling after a recent limit: the account list shows ⏳, the time left and where the time came from (reset time from error / daily reset time / recovery history / estimate). The account is tried again once the cooldown ends; a successful answer clears the cooldown earlier. If the estimate is too long for you, switch the cooldown mode to *Estimate* and set a shorter fallback, or to *Off*.
- **Cooldown says «estimate» although the error had a reset time.** Only certain gateway errors name a reset time (`resetsAt` field or a message like "They reset at 21:00"); the plain `FreeUsageLimitError` used today has none. After the account has answered at least once after a limit, its learned recovery window replaces the estimate automatically.
- **“Model unavailable” right after rotation.** The provider catalog reloads asynchronously; the plugin already waits 2.5 s. If you rotated manually through OpenCode's own UI, wait a moment and send the message again.
- **No accounts in the list.** Sign in to at least one OpenCode account in OpenCode Desktop / CLI, then press *Обновить* or restart OpenCode.
- **The plugin is not visible.** Check that `plugin.toml`, `index.ts` and `init.ts` are in `~/.config/opencode/plugins/opencode-free-limit/`, that `opencode.json` has no `"-opencode-free-limit"` entry, restart Desktop and accept the trust prompt.
- **A provider needs a proxy.** Proxy variables are left untouched by the plugin. Set `HTTPS_PROXY` / `HTTP_PROXY` (for example `http://127.0.0.1:10809`) and `NO_PROXY=127.0.0.1,localhost,::1` in the environment and fully restart OpenCode — the `opencode-cli serve --service` process must restart too so it inherits them.
- **Duplicate accounts / an old login keeps getting picked.** New logins are checked automatically: a repeat login of an existing account is rolled back and the previous active account restored. Old duplicates created before 2.5.0 are still collapsed by the plugin; read their credential IDs from the accounts list (or RPC `accounts`) and put stale ones into `skipCredentials` in `settings.json`.

## Privacy and fair use

- Credentials stay in OpenCode's own storage; the plugin only asks OpenCode to activate one of them and never prints, copies or sends tokens anywhere.
- All logs stay local in `reset-limit.log`. No analytics, no external requests, no system-wide network or registry changes.
- The plugin is an unofficial convenience tool, not affiliated with OpenCode. It only rotates between OpenCode accounts that you have signed in yourself and does not bypass quotas — it uses the quota of the next account you own. Free-tier rules and limits may change at any time.

## Contributing

Issues and pull requests are welcome. The code is a few TypeScript files with no build step (`index.ts`, `init.ts`, `tui.tsx`, `locales/`); keep changes small, test with a real OpenCode Desktop installation and update `README.md` / `README.ru.md` when behaviour changes.

## License

[MIT](LICENSE) © 2026 fedorka812
