# Changelog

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
