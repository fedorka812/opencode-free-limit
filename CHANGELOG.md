# Changelog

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
