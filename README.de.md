<p align="center">
  <img src="assets/banner.svg" alt="OpenCode Free Unlimited" width="100%">
</p>

<p align="center">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/English-555?style=flat-square"></a>
  <a href="README.ru.md"><img alt="Русский" src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-555?style=flat-square"></a>
  <a href="README.de.md"><img alt="Deutsch" src="https://img.shields.io/badge/Deutsch-2f81f7?style=flat-square"></a>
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

**OpenCode Free Unlimited** ist ein lokales Plugin für [OpenCode Desktop](https://opencode.ai), das kostenlose Modelle unbegrenzt wirken lässt: Wenn das kostenlose Kontingent des aktuellen OpenCode-Kontos aufgebraucht ist, wechselt das Plugin zum nächsten angemeldeten Konto und **macht im selben Chat weiter** — oder, wenn der Ein-Chat-Modus ausgeschaltet ist, in einem neuen Folgechat mit kompakter Kurzfassung. Auf Knopfdruck oder vollautomatisch.

> Ein Plugin-Ordner, kein Proxy, keine externen Server, keine Telemetrie. Alles läuft in OpenCode mit deinen eigenen angemeldeten Konten.

---

## Funktionen

- **Ein-Chat-Modus (Standard)** — bei einem kostenlosen Limit wird das Konto gewechselt, dem Chat eine frische native Sitzungsbindung gegeben und derselbe Request automatisch wiederholt: gleicher Chat, gleiche Nachricht, gleicher Verlauf.
- **Kluger Cooldown-Tracker** — das Ende der Pause wird aus der zuverlässigsten Quelle bestimmt: Reset-Zeit aus der Fehlermeldung (`resetsAt` oder Text wie „They reset at 21:00“), gelernte Tageszeit, beobachteter Erholungsverlauf des Kontos oder die konfigurierte Schätzung. `retryAfter` wird absichtlich nicht verwendet (der Gateway jittert ihn).
- **Dialog „Alle Konten im Cooldown“** — im Ein-Chat-Modus wird nie automatisch ein neuer Chat geöffnet. Sind keine Konten bereit, zeigt das Plugin ein Fenster mit der Anzahl der Konten im Cooldown, dem nächsten Reset samt Konto und **Konto hinzufügen…**; nach ausgeschöpften Wiederholungen erscheint zusätzlich **Erneut versuchen**.
- **Konten hinzufügen & Duplikatprüfung** — Anmeldung per offiziellem OpenCode-Gerätecode. Ist das Konto bereits in der Liste, wird der vorherige aktive Account wiederhergestellt und das doppelte Credential entfernt.
- **Kontextanzeige** — die Schaltfläche über der Eingabe zeigt die Kontextnutzung (`OpenCode Free · 50 %`).
- **Sprache der Oberfläche** — in den Plugin-Einstellungen wählbar: Automatisch (OpenCode), English, Русский, Deutsch, Español, 中文.
- **Statistik & Benachrichtigungen** — Statuszeile „Bereit / Cooldown / nächster Reset“ in den Einstellungen; Systembenachrichtigungen lassen sich abschalten.
- **Fallback mit Kurzfassung** (nur `singleChat: false`) — ein neuer Chat erhält eine kompakte Kurzfassung (Ziel, Zustand, letzte Runden, Dateien, Git) statt der ganzen Historie.
- **Lokal & transparent** — lesbarer TypeScript-Code, menschenlesbares `reset-limit.log`, keine Daten verlassen deinen Rechner außer den normalen OpenCode-Anfragen.

## Wie es funktioniert

1. Bei `provider.free-limit` wird das aktuelle Konto als „im Cooldown“ markiert; die Reset-Zeit kommt aus der Fehlermeldung, der Tageszeit, dem Erholungsverlauf oder der Schätzung.
2. Das Plugin wählt das nächste bevorzugte Konto (Reihenfolge aus `settings.json`), aktiviert es und wartet kurz, bis der Modellkatalog aktualisiert ist.
3. **Ein-Chat-Pfad:** Das Plugin erzeugt eine frische native Sitzungs-ID, speichert sie in `state.json` und der `model.request`-Hook ersetzt die vier Affinity-Header für alle Anfragen dieses Chats. Der `retry`-Hook lässt OpenCode denselben Aufruf wiederholen — ohne neuen Chat.
4. Sind alle Konten im Cooldown, wird kein neuer Chat geöffnet: Die GUI zeigt das Hinweisfenster mit **Konto hinzufügen…** (und **Erneut versuchen**, wenn die Wiederholungen aufgebraucht sind).
5. **Fallback** (`singleChat: false` oder manuelles Umschalten in den alten Modus): Ein neuer Chat mit kompakter Kurzfassung wird erstellt; die Kopie landet in `last-handoff.md`.
6. Nach einer erfolgreichen Antwort werden Cooldown und Wiederholungszähler zurückgesetzt und die beobachtete Erholungszeit gelernt.

## Voraussetzungen

- OpenCode **Desktop** mit GUI-Plugin-API **Contract 1.22** (getestet mit Desktop 2.x / CLI 2.7.0). Die Terminal-Hälfte (`tui.tsx`) benötigt eine CLI mit `@opencode/plugin/tui` (2.7.0+).
- Mindestens ein angemeldetes OpenCode-Konto; für flüssiges Wechseln 3–5 Konten.

## Installation

1. Lege den Plugin-Ordner unter `~/.config/opencode/plugins/opencode-free-limit` ab (Windows: `%USERPROFILE%\.config\opencode\plugins\opencode-free-limit`). Der Ordner muss `plugin.toml`, `index.ts`, `init.ts` und `i18n.ts` enthalten; `tui.tsx` und `locales/` werden automatisch mitgeladen.
2. Alternativ kannst du das Plugin in `opencode.json` eintragen:

```json
{
  "plugins": ["file:///C:/Users/you/.config/opencode/plugins/opencode-free-limit/plugin.toml"]
}
```

3. Auf Windows hilft `.\scripts\install.ps1` beim Kopieren.
4. Starte OpenCode Desktop neu und bestätige die Vertrauensabfrage.

## Einstellungen (`settings.json`)

`settings.json` ist optional; ohne Datei gelten die Standardwerte. Änderungen in der Oberfläche schreiben die Datei automatisch.

| Schlüssel | Typ | Beschreibung |
| --- | --- | --- |
| `accountOrder` | `string[]` | Bevorzugte Rotationsreihenfolge (Kontolabels/E-Mails). |
| `skipCredentials` | `string[]` | Credential-IDs, die ignoriert werden sollen. |
| `singleChat` | `boolean` | Im selben Chat weitermachen (Standard `true`). `false` = neuer Chat mit Kurzfassung. |
| `notifyOnReset` | `boolean` | Systembenachrichtigung nach einem Reset (Standard `true`). |
| `language` | `string` | Sprache der Plugin-Oberfläche: `auto`, `en`, `ru`, `de`, `es`, `zh`. Standard `auto`. |
| `cooldownMode` | `"smart" \| "learned" \| "estimate" \| "off"` | Wie die Cooldown-Zeit gewählt wird. |
| `cooldownMinutes` | `number` | Fallback-Schätzung in Minuten (Standard `480`, `0` = keine Schätzung). |
| `handoffBudgetChars` | `number` | Maximalgröße der Kurzfassung (Standard `24000`). |
| `includeGitStatus` | `boolean` | `git status` / `git diff --stat` in die Kurzfassung aufnehmen. |
| `maxAutoResetChain` | `number` | Obergrenze für automatische Wiederholungen. |

## Verwendung

| Wo | Aktion |
| --- | --- |
| Schaltfläche **OpenCode Free · NN%** | Kontextnutzung · *Limit zurücksetzen und weiter* · *Konto wechseln* · *Konten (N)* · *Konto hinzufügen…* · *Auto-Reset: an/aus* · *Einstellungen & Konten…* |
| Slash-Befehle (GUI) | `/reset-limit [Text]` · `/rotate-account` · `/accounts` · `/add-account` · `/auto-reset on\|off` |
| TUI (`tui.tsx`) | `/rotate-account` · `/accounts` · `/auto-reset [on\|off]` · `/limit-status` · Kontextanzeige in der Fußzeile |
| Einstellungen | **Einstellungen → OpenCode Free**: Status, Zusammenfassung, Konten, Ein-Chat-Modus, Cooldown, Sprache, Benachrichtigungen, vollständiges Deaktivieren |
| Auto-Reset | Bei `provider.free-limit` Konto wechseln und im selben Chat wiederholen; bei allen Konten im Cooldown erscheint das Hinweisfenster |

## Dateien

| Datei | Zweck |
| --- | --- |
| `index.ts` | Serverteil: `/reset-limit`, RPC-Methoden, Hooks, Cooldowns, Hinweise, Konto-Rotation, Duplikatprüfung. |
| `usage.ts` | Read-only-Bericht pro Konto aus der lokalen OpenCode-DB: Nachrichten, Tokens, Cache, Limits, letzte Aktivitat, 24 h / 5 h. Fur RPC `usage` und `/usage`. |
| `cooldown.ts` | Reine Cooldown-Logik (Reset-Zeit-Erkennung, Modi); Tests in `scripts/test-cooldown.ts`. |
| `init.ts` | Desktop-GUI: Schaltfläche, Einstellungsseite, Dialoge, Sprachwahl, Toasts. |
| `i18n.ts` | Gebündelte Sprachkataloge für die Sprachwahl (aus `locales/*.json` erzeugt). |
| `tui.tsx` | Terminal-Oberfläche. |
| `locales/*.json` | Übersetzungen (en, ru, de, es, zh); `node scripts/build-i18n.mjs` aktualisiert `i18n.ts`. |
| `plugin.toml` | GUI-Manifest (Contract 1.22, Store `auto-reset`). |
| `settings.example.json` | Beispiel für `settings.json`. |

## Fehlerbehebung

- **Chat zeigt nach dem Wechsel noch das Limit:** Im Ein-Chat-Modus *Limit zurücksetzen und weiter* drücken oder `/reset-limit` senden. Bei ausgeschaltetem Ein-Chat-Modus im neuen Folgechat weiterarbeiten.
- **Konto wird übersprungen:** Es ist im Cooldown; in der Kontoliste siehst du Restzeit und Quelle. Modus auf *Nur Schätzung* mit kleinerem Wert oder *Aus* stellen, um schneller erneut zu versuchen.
- **Alle Konten im Cooldown:** Das Fenster zeigt den nächsten Reset; neues Konto hinzufügen und die Nachricht erneut senden.
- **Plugin nicht sichtbar:** Prüfe, ob `plugin.toml`, `index.ts`, `init.ts`, `i18n.ts` im Plugin-Ordner liegen, `opencode.json` kein `"-opencode-free-limit"` enthält, und starte Desktop neu.
- **Proxy für andere Anbieter:** Das Plugin entfernt keine Proxy-Variablen; setze `HTTPS_PROXY`/`HTTP_PROXY` und `NO_PROXY=127.0.0.1,localhost,::1` und starte OpenCode vollständig neu.

Ausführliche Dokumentation: [English](README.md) · [Русский](README.ru.md).

## Lizenz

MIT
