# Changelog

## 2.9.0 - 2027-01-01

- **Account management in Settings.** The accounts section now has an **Add account** row (same device-code flow as the button above) and a **Remove** button on every account row. Remove asks for confirmation, deletes **all duplicate OAuth logins of that account** (not just the one row), activates another account first when the removed one is active, and clears its cooldown, affinity overrides and stale `skipCredentials` ids. New RPC `removeAccount`; GUI dialog `remove-account`.
- **Fixed the cooldown dropdowns opening at the top.** `ui.select` was created without a `key`; OpenCode Desktop anchors the select popover by that key, so without it the menu opened at the top edge. Added keys `settings-language`, `settings-cooldown-mode`, `settings-cooldown-minutes`, `settings-handoff-budget`.
- **Localized** the new remove/add texts in EN/RU/DE/ES/ZH (`common.cancel`, `settings.removeButton`, `settings.addAccountDesc`, `remove.*`); catalogs now 197 keys.
- **Version:** package/plugin manifest 2.9.0.

## 2.8.0 - 2027-01-01

- **Free quota is daily and resets at 00:00 UTC.** The plain `FreeUsageLimitError` means "today's free messages are used up"; OpenCode Console meters use "midnight UTC". A first free-limit cooldown now ends at the next 00:00 UTC instead of an 8 h estimate. This fixes the 01.01.2027 incident where accounts limited at 03:11-05:36 UTC still returned 429 at 17:00 UTC (11.4-13.8 h later), the UI showed "no limits", and a compaction request rotated through four still-limited accounts.
- **Failed midnight probe -> rolling 24 h mark.** If an account is still 429 after the midnight probe, the next check is the original limit + 24 h (max of that and now + 10 min), then a one-day quarantine. This covers both a UTC-midnight reset and a rolling daily quota.
- **The streak start is preserved.** A late 429 (e.g. 13.8 h after the limit) no longer replaces `limitedAt` with the current time. The backoff is anchored to the previous window end, so a late probe cannot push the reset to ~30 h after the real limit.
- **No learned 18 h window from a daily gap.** A successful answer after a `daily-utc` cooldown clears it without feeding the 18 h bucket; the next limit still uses the daily UTC reset.
- **GUI:** the cooldown source `daily-utc` is shown as the daily reset time.
- **Observed:** at 20:00 MSK on 01.01.2027 all nine accounts were still 429; the new state waits for 00:00 UTC (03:00 MSK) and then falls back to the 24 h mark if needed.
- **Version:** package/plugin manifest 2.8.0.

## 2.7.0 - 2027-01-01

- **Cooldowns no longer slide on repeated 429s.** A free-limit event for an account that is already cooling now keeps the original `limitedAt`/`until` and only bumps `fails`. Before, every parallel chat or in-flight request pushed the reset another 8 hours forward (one account ended with `fails: 6` and a reset 3 minutes later than the first hit), which delayed real recoveries and prevented the learned window from being trusted. A real `resetsAt` / "resets at ..." hint still updates the window.
- **Escalating fallback estimate.** When a cooldown expires and the account still returns 429, the next estimate backs off 8 h -> 16 h -> 24 h (`probeFails`, separate from the raw event count) instead of retrying the same 8 h window forever. A successful answer clears both counters.
- **Newest duplicate credential wins.** When the same OpenCode account has several OAuth logins (re-auth creates duplicates), rotation now keeps the one with the latest access-token expiry instead of the oldest. Old duplicate logins could be stale/revoked and fail with 401 or an instant 429.
- **Quieter logs and notices.** Repeated 429s from parallel chats are logged as `free-limit repeated on a cooling account` at most once per 5 minutes per account; the all-cooling notice is published at most once per 2 minutes per chat. This removes the 30-60 second notice/log spam seen with several parallel sessions.
- **Per-account usage report (`/usage`).** New `usage` RPC and GUI/TUI slash command read the local OpenCode DB (read-only) and show messages, input/output/reasoning tokens, cache reads, free-limit count, last activity and current cooldown per account, plus 24 h / 5 h totals. New `usage.ts`; no network calls and no writes.
- **Version:** package/plugin manifest 2.7.0.

## 2.6.0 — 2026-12-31

- **In-plugin interface language selector.** New setting `language` (`auto`, `en`, `ru`, `de`, `es`, `zh`; default `auto`) and a **Plugin language** select in **Settings → OpenCode Free**. `auto` follows the OpenCode Desktop interface language; any fixed language switches the plugin texts immediately without restarting, with English fallback for missing keys. Numbers/dates keep the host's formatting.
- **New locale catalogs: Deutsch (de), Español (es), 中文 (zh).** All five catalogs (`locales/en.json`, `ru.json`, `de.json`, `es.json`, `zh.json`) have the same 183 keys and placeholders.
- **Bundled catalogs + generator.** GUI catalogs are bundled into `i18n.ts` by `scripts/build-i18n.mjs` (so the language selector does not depend on the host `I18n.T` catalog). CI checks that every `locales/*.json` file is in sync and that `i18n.ts` is up to date; `install.ps1` copies `i18n.ts` and the new READMEs.
- **Repository README language buttons.** The header of every README now has badge buttons linking to all localizations: English, Русский, Deutsch, Español, 中文. Added `README.de.md`, `README.es.md`, `README.zh.md`.
- **RPC:** `getSettings` / `setSettings` expose `language`.

## 2.5.0 — 2026-12-31

- **All accounts cooling → a clear dialog instead of a surprise new chat.** In single-chat mode the retry hook no longer falls back to a continuation chat: when no account is ready it stops, publishes a notice (`status.notice` + RPC event `notice`), and the Desktop shows a dialog with the cooling count, the nearest reset time/account and **Add account…**; after retry exhaustion the dialog also offers **Try again**. Automatic new-chat handoff now happens only with `singleChat: false` (manual reset in single-chat mode also never creates a new chat).
- **Status summary in Settings.** The "OpenCode Free" page shows `Ready: X of N · cooling: Y · nearest reset at HH:MM (account)` under the active account.
- **System notifications toggle.** New `notifyOnReset` setting and **System notifications** checkbox disable OS notifications (toasts in the app stay); default `true`.
- **Duplicate account check on sign-in.** `addAccount` snapshots the credential list; if the new login belongs to an account that is already present (same `accountID` or label), the previous active credential is restored, the freshly created duplicate credential is deleted and the UI shows an info toast instead of adding a duplicate.
- **Narrow-window cooldown settings.** The cooldown mode row now has a short title/description, short option labels and a full-width help line below the card (no more one-word-per-line description next to a centered select). The fallback estimate description is shortened too.
- **RPC:** `status` returns `notifyOnReset` and a pending `notice`; new `ackNotice`; `waitAccount` returns `duplicate`; RPC event `notice`; `getSettings`/`setSettings` expose `notifyOnReset`.

## 2.4.1 — 2026-12-31

- **No duplicate auto-reset row in Settings → Plugins.** Removed the `ctx.AddSetting` registration, so **Settings → Extensions → Plugins** no longer shows a separate "OpenCode free-limit auto-reset" row. The toggle stays in the plugin's own **Settings → OpenCode Free**, in the composer pill menu and in `/auto-reset on|off`.
- **Brief UI removed from the default single-chat flow.** The **Latest brief** ("Последний конспект") section and the *Показать конспект* / *Скопировать конспект* pill actions are hidden while **Continue in this chat** is on (default); together with the fallback handoff settings they appear only when single-chat continuation is turned off. Removed the GUI `/brief` command and the TUI `/brief` command; `/limit-status` shows brief stats only in fallback mode.
- **Fallback preserved.** Brief generation, `last-handoff.md` and the server RPC `brief` remain, because the plugin still opens a new chat with a brief automatically when `singleChat: false` or after the same-chat retries are exhausted.

## 2.4.0 — 2026-12-31

- **Proxy environment variables are no longer stripped.** Previous versions deleted `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` from the OpenCode process on load, which broke other providers that need a local proxy (e.g. `refuseless`). The plugin now only appends `127.0.0.1,localhost,::1` to `NO_PROXY` and leaves proxy settings and other providers untouched.
- **Cooldown end from the error itself (smart mode).** OpenCode's TUI reads a `resetsAt` field from the error response body ("OpenCode Console names it `resetsAt` in every protocol's error envelope"), and older/other messages spell the time out in text ("You've used today's free messages. They reset at 21:00.", "They reset at 5:30 AM · 10/29/2026.", "It resets at Oct 28, 2026, 8:00 PM.", "resets in 2 hours"). The new `cooldown.ts` parser extracts `resetsAt`/`resets_at` fields from the error JSON, metadata or message (ISO, epoch ms/s) and such text in several date/time formats (ISO, month names, `MM/DD/YYYY` + `HH:MM`/AM-PM, `DD.MM.YYYY`, clock-only, relative), then the cooldown `until` is set to that time. A clock-only time ("reset at 21:00") is remembered per account as its daily reset time-of-day and reused for later limits of that account.
- **Learned recovery window.** When an account answers successfully after a limit (≥30 min later), the observed gap becomes that account's recovery window (≤1 h → 2 h, 2–4 h → 4 h, 5–11 h → 12 h, 12–23 h → 18 h, 24 h+ → 24 h; stored in `state.json` under `recovery`). Without a reset hint the next cooldown for that account uses this window instead of the generic estimate.
- **`retryAfterMs` is still never used as a reset time.** OpenCode's own Desktop source says the gateway jitters a free-tier refusal's `retry-after` on purpose; the plain `FreeUsageLimitError` seen today carries no reset time (only ~60–75 min jittered `retryAfterMs`), so for it the tracker uses: learned recovery → `cooldownMinutes` estimate (default 480).
- **New setting `cooldownMode`**: `smart` (default — hint → daily time → learned window → estimate), `learned` (explicit reset hints + learned window + estimate, without reusing a remembered daily time), `estimate` (fixed `cooldownMinutes` only), `off` (don't track). GUI select "Account cooldown mode"; RPC `getSettings`/`setSettings`/`status` expose it; `accounts` returns `cooldownSource` and `hintUntil`; the account list shows where the cooldown time came from (reset time from error / daily reset time / recovery history / estimate).
- **Settings layout/wording fix:** the handoff settings are now titled "Fallback: new chat with a brief" and hidden while **Continue in this chat** is on (default) — instead a one-line hint explains that the brief is only a fallback for when same-chat retries fail; the brief size and git options appear when single-chat continuation is turned off (`singleChat: false`). The cooldown controls are split into "Account cooldown mode" and "Fallback cooldown estimate".
- **Tests/CI:** `cooldown.ts` pure helpers (`parseResetHint`, `hintFromText`, `parseResetText`, `computeCooldown`, `learnedWindowMs`, `nextDailyOccurrence`) with unit tests in `scripts/test-cooldown.ts` (`bun scripts/test-cooldown.ts`, run in CI); `cooldown.ts` added to the plugin files and `install.ps1`.

## 2.3.0 — 2026-12-30

- **Single-chat mode (default).** On a free limit the plugin now continues in the **same chat** instead of jumping to a new one: it records the account cooldown, rotates to the next preferred account, assigns the chat a fresh native-format session affinity (the gateway free limit is tied to the `x-opencode-session` / `x-session-affinity` headers derived from the session ID) and lets OpenCode retry the same request. Implemented with a `model.request` hook that rewrites `x-opencode-session`, `x-session-affinity`, `X-Session-Id` and `x-opencode-session-id` for every request of the chat (children and forks inherit the override); overrides persist in `state.json`. Up to 3 same-chat retries per burst, then the v2.2 continuation chat with a brief is used as automatic fallback. Setting `singleChat: false` restores the old behavior.
- **Cooldown tracker (1).** Per-account free-limit history in `state.json`: estimated recovery window (default 8 h / `cooldownMinutes`, the gateway `retryAfter` is jittered and not trusted), rotation prefers accounts whose window passed and skips recently limited ones; if all are cooling, the one whose window ends soonest is picked. Success (`http.response` hook 2xx) clears the cooldown. RPC `accounts` now returns `cooling`, `cooldownUntil`, `cooldownLeftMin`, `fails`; the GUI account list and `/accounts` show ⏳ with time left.
- **Quick account switch (2).** New RPC `rotate` (`{ sessionID? }`), *Сменить аккаунт* in the pill / settings / palette and `/rotate-account` (GUI + TUI): rotates the credential and refreshes the chat affinity without creating a new chat or sending a message.
- **Context indicator + brief view/copy (5).** The composer pill label shows context usage (`OpenCode Free · NN%`), and the menu has *Показать конспект* (modal dialog with the brief) and *Скопировать конспект*; the Settings page shows brief stats with the same buttons. New RPC `context` (tokens/limit/percent + brief stats) and `brief` (text, chars, tokens estimate, saved time, source). The TUI footer shows `OC Free · tokens (NN%)`.
- **Localization EN/RU + TUI part (6).** GUI strings moved to `locales/en.json` and `locales/ru.json` via the host `I18n` service (follows the Desktop interface language; English fallback). New `tui.tsx` terminal-UI half: `/rotate-account`, `/accounts`, `/auto-reset [on|off]`, `/brief`, `/limit-status` and the footer context indicator (Russian/English by locale). `package.json` exports `./tui`; local plugin folders load `tui.tsx` from the root automatically.
- **New RPC methods:** `rotate`, `brief`, `context`; `accounts` extended with cooldown fields; `status`/`getSettings`/`setSettings` extended with `singleChat` and `cooldownMinutes`. Fixed `maxAutoResetChain` in `getSettings` (returned 1 when unset).
- **Runtime state file:** `state.json` (cooldowns + per-chat affinity overrides), git-ignored.
- **Docs/tests:** README (EN/RU) and banner updated for 2.3.0; CI validates locale JSON/catalog sync/used keys and transpiles `tui.tsx`.

## 2.2.0 — 2026-12-30

- **Smart handoff instead of a context bomb.** A continuation chat now receives a compact, bounded brief (~12–17k chars by default budget of 24 000) stored as the session instruction entry `opencode-free-limit.handoff` (`<context key="...">` block) instead of the whole transcript pasted into one huge user message. The prompt sent to the new chat is just the user's message (or "continue…") — the brief is not duplicated in it.
- **Brief contents:** goal (previous brief → `## Objective` of the latest compaction summary → last user request), state (compaction summary with head and tail kept, or previous brief state for chained resets), latest user/assistant text turns within the remaining budget, touched files (project-relative working set from tool calls), optional `git status` / `git diff --stat` of the session directory.
- **Stable across chained resets:** the brief is rebuilt every time from goal + state + latest turns within the same budget, so the first request of every continuation stays small and does not grow from reset to reset (6 chained resets in the test stayed at the same size). Old v2.x handoff messages are detected and filtered out of turns.
- **Copy for inspection:** each brief is written to `last-handoff.md` in the plugin folder.
- **Settings:** `handoffBudgetChars` (4 000–110 000, default 24 000), `includeGitStatus`; new RPC methods `getSettings` / `setSettings`; **Settings → OpenCode Free** now has "Размер конспекта" dropdown and "Учитывать рабочую копию git" checkbox.
- Legacy `maxTranscriptChars` from v2.0–2.1 is accepted but no longer used.

## 2.1.0 — 2026-12-30

- **Full disable / enable:** new *«Выключить плагин полностью…»* button on the Settings page, palette command **OpenCode Free: выключить плагин полностью**, `disable` RPC method and `scripts/toggle.ps1` / `toggle.cmd` helpers. Adds or removes `"-opencode-free-limit"` in the top-level `plugins` array of the global `opencode.json` (JSONC-safe, formatting preserved, backup first, inserts the `plugins` key if missing).
- Plugin unload now disposes its RPC, retry hook and command registrations cleanly.
- Per-user `settings.json`: `accountOrder`, `skipCredentials`, `maxTranscriptChars`, `maxAutoResetChain`; `settings.example.json` added.
- Dynamic paths: plugin directory resolved from `import.meta.url`, OpenCode service file resolved from `OPENCODE_SERVICE_FILE`, `~/.local/state/opencode/service.json` or `XDG_STATE_HOME`; `OPENCODE_CONFIG` is respected when disabling.
- Plugin manifest renamed to **OpenCode Free Unlimited** (id/title unchanged) with a version bump.
- Documentation: English + Russian README, banner, changelog, MIT license, install helper.

## 2.0.0 — 2026-12-30

- Unified server and GUI halves into a single plugin folder `opencode-free-limit` (replaces separate `egress-plugin`, `reset-limit-plugin` and old GUI plugin).
- Server half: `/reset-limit [text]` command, RPC `opencode-free-limit` (`accounts`, `status`, `setAutoReset`, `reset`, `addAccount`, `waitAccount`), `retry` hook for `provider.free-limit` with automatic account rotation and continuation chat, transcript handoff (up to 110 000 chars), chain limit.
- GUI half: composer pill **OpenCode Free**, **Settings → OpenCode Free** page, **Settings → Plugins** checkbox for auto-reset, slash commands `/accounts`, `/add-account`, `/auto-reset on|off`, palette commands `mod+alt+r` / `mod+alt+a`, auto-open of continuation chats with toast and system notification.
- Account rotation: one credential per account, `accountOrder` sorting, skipping stale credential IDs, 2.5 s pause after activation for the model catalog to reload.
- Proxy no longer required: stale proxy env vars are stripped inside the OpenCode process only.
