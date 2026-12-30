import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// OpenCode Free Unlimited — server half (same folder as init.ts / plugin.toml).
//
// What it does
//   /reset-limit [text]  switches the active OpenCode credential to the next valid oauth account,
//                        waits for the model catalog to settle, creates a continuation chat with a
//                        compact text transcript of the current chat and sends the user's text there.
//                        The old chat is left untouched: any new item wakes its stuck runner and shows
//                        the free-limit error again.
//   auto-reset           a retry hook watches for provider.free-limit on the opencode provider and runs
//                        the same flow automatically (toggle in auto-reset.json / GUI).
//   RPC opencode-free-limit — used by the GUI half:
//                        accounts, status, setAutoReset, reset, addAccount, waitAccount, disable.
//
// Everything is local: plugin API + the local OpenCode service HTTP API (Basic auth from service.json).

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const LOG_PATH = join(PLUGIN_DIR, "reset-limit.log")
const AUTO_FILE = join(PLUGIN_DIR, "auto-reset.json")
const SETTINGS_FILE = join(PLUGIN_DIR, "settings.json")
const MAX_TRANSCRIPT_CHARS_DEFAULT = 110000
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]

type PluginSettings = {
  /** Preferred rotation order (account labels / emails). Unknown labels go after them in API order. */
  accountOrder?: string[]
  /** Credential ids that must be ignored (e.g. a stale login of an account that has a newer one). */
  skipCredentials?: string[]
  /** How many characters of chat history to carry into the continuation chat. */
  maxTranscriptChars?: number
  /** How many automatic resets may chain from one chat (defaults to the number of accounts). */
  maxAutoResetChain?: number
}

type Cred = {
  id: string
  label?: string
  active?: boolean
  integrationID?: string
  value?: {
    type?: string
    access?: string
    key?: string
    metadata?: { accountID?: string; email?: string; orgID?: string }
  }
}

function log(...parts: unknown[]) {
  try {
    const line =
      `[${new Date().toISOString()}] ` +
      parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ") +
      "\n"
    appendFileSync(LOG_PATH, line)
  } catch {}
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function readSettings(): PluginSettings {
  try {
    if (!existsSync(SETTINGS_FILE)) return {}
    const j = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"))
    return j && typeof j === "object" ? (j as PluginSettings) : {}
  } catch (e) {
    log("settings.json read failed", String(e))
    return {}
  }
}

function serviceFileCandidates(): string[] {
  const list: string[] = []
  if (process.env.OPENCODE_SERVICE_FILE) list.push(process.env.OPENCODE_SERVICE_FILE)
  const home = homedir()
  list.push(join(home, ".local", "state", "opencode", "service.json"))
  if (process.env.XDG_STATE_HOME) list.push(join(process.env.XDG_STATE_HOME, "opencode", "service.json"))
  return list
}

function serviceAuth(): { url: string; auth: string } | null {
  for (const file of serviceFileCandidates()) {
    try {
      const j = JSON.parse(readFileSync(file, "utf8"))
      if (!j?.url) continue
      return {
        url: String(j.url),
        auth: "Basic " + Buffer.from("opencode:" + String(j.password ?? "")).toString("base64"),
      }
    } catch {}
  }
  log("serviceAuth failed: service.json not found in", serviceFileCandidates().join(", "))
  return null
}

async function serverGet(path: string): Promise<any> {
  const svc = serviceAuth()
  if (!svc) throw new Error("no service.json")
  const res = await fetch(svc.url + path, { headers: { authorization: svc.auth, accept: "application/json" } })
  if (!res.ok) throw new Error(`${res.status} GET ${path}`)
  return await res.json()
}

async function listCreds(): Promise<Cred[]> {
  const parsed = await serverGet("/api/credential")
  const data = Array.isArray(parsed) ? parsed : parsed?.data
  return Array.isArray(data) ? (data as Cred[]) : []
}

function readAutoReset(): boolean {
  try {
    if (!existsSync(AUTO_FILE)) return true
    const j = JSON.parse(readFileSync(AUTO_FILE, "utf8"))
    return j?.enabled !== false
  } catch {
    return true
  }
}

function writeAutoReset(enabled: boolean) {
  try {
    writeFileSync(AUTO_FILE, JSON.stringify({ enabled }, null, 2) + "\n")
  } catch (e) {
    log("writeAutoReset failed", String(e))
  }
}

// Drop proxy env vars that a launcher may pass into the OpenCode process. A stale HTTP(S)_PROXY
// pointing at a dead local proxy makes every request fail with ECONNREFUSED; the gateway accepts
// requests from the genuine client directly and quota is per account, not per IP.
function cleanProxyEnv() {
  const removed: string[] = []
  for (const k of PROXY_KEYS) {
    if (process.env[k] !== undefined) {
      removed.push(`${k}=${process.env[k]}`)
      delete process.env[k]
    }
  }
  process.env.NO_PROXY = "127.0.0.1,localhost,::1"
  process.env.no_proxy = "127.0.0.1,localhost,::1"
  if (removed.length) log("cleared proxy env inside OpenCode:", removed.join(", "))
}

function accountKey(c: Cred): string {
  return c.value?.metadata?.accountID || c.id
}

function accountLabel(c: Cred): string {
  return c.label || c.value?.metadata?.email || c.id
}

function accountList(creds: Cred[], settings: PluginSettings): Cred[] {
  const skip = new Set(settings.skipCredentials ?? [])
  const order = settings.accountOrder ?? []
  const oauth = creds.filter(
    (c) => c.integrationID === "opencode" && c.value?.type === "oauth" && !!c.value?.access && !skip.has(c.id),
  )
  // one credential per OpenCode account (same accountID = same account)
  const byAccount = new Map<string, Cred>()
  for (const c of oauth) {
    const acc = accountKey(c)
    if (!byAccount.has(acc)) byAccount.set(acc, c)
  }
  return [...byAccount.values()].sort((a, b) => {
    const ia = order.indexOf(accountLabel(a))
    const ib = order.indexOf(accountLabel(b))
    return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib)
  })
}

async function accountsInfo(): Promise<{ active: string; accounts: { label: string; id: string; active: boolean }[] }> {
  const creds = (await listCreds()).filter((c) => c.integrationID === "opencode")
  const active = creds.find((c) => c.active)
  const activeAcc = active ? accountKey(active) : ""
  const accounts = accountList(creds, readSettings()).map((a) => ({
    label: accountLabel(a),
    id: a.id,
    active: accountKey(a) === activeAcc,
  }))
  return { active: active ? accountLabel(active) : "", accounts }
}

async function rotateAccount(ctx: any): Promise<{ label?: string; id?: string; switched: boolean }> {
  try {
    const creds = (await listCreds()).filter((c) => c.integrationID === "opencode")
    const accounts = accountList(creds, readSettings())
    if (accounts.length === 0) return { switched: false }

    const active = creds.find((c) => c.active)
    const activeAcc = active ? accountKey(active) : ""
    const idx = accounts.findIndex((c) => accountKey(c) === activeAcc)
    const next = accounts[(idx + 1) % accounts.length]
    if (!next) return { switched: false }
    if (next.active) {
      log("rotate: already active", accountLabel(next), next.id)
      return { label: accountLabel(next), id: next.id, switched: false }
    }
    await ctx.credential.activate({ credentialID: next.id })
    log("rotate: switched to", accountLabel(next), next.id, "from", active ? accountLabel(active) : "(none)")
    return { label: accountLabel(next), id: next.id, switched: true }
  } catch (e) {
    log("rotate failed", String(e))
    return { switched: false }
  }
}

async function getMessages(sessionID: string): Promise<any[]> {
  try {
    const parsed = await serverGet(`/api/session/${sessionID}/message?limit=200&order=desc`)
    const data = Array.isArray(parsed) ? parsed : parsed?.data
    if (!Array.isArray(data)) return []
    return data.slice().reverse() // chronological
  } catch (e) {
    log("getMessages failed", String(e))
    return []
  }
}

function buildTranscript(msgs: any[], maxChars: number): { text: string; count: number } {
  const parts: string[] = []
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue
    if (m.type === "user") {
      const t = String(m.text ?? "").trim()
      if (t) parts.push(`[ПОЛЬЗОВАТЕЛЬ]\n${t}`)
    } else if (m.type === "assistant") {
      const content = Array.isArray(m.content) ? m.content : []
      const text = content
        .filter((p: any) => p && p.type === "text" && typeof p.text === "string" && p.text.trim())
        .map((p: any) => String(p.text).trim())
        .join("\n")
        .trim()
      if (text) parts.push(`[АССИСТЕНТ]\n${text}`)
    } else if (m.type === "compaction" && (m.summary || m.text)) {
      const t = String(m.summary ?? m.text ?? "").trim()
      if (t) parts.push(`[СЖАТАЯ ИСТОРИЯ]\n${t}`)
    }
  }
  let text = parts.join("\n\n")
  if (text.length > maxChars) {
    text = "…(ранняя часть истории опущена)…\n\n" + text.slice(text.length - maxChars)
  }
  return { text, count: parts.length }
}

type ResetResult = { ok: boolean; sessionID?: string; account?: string; error?: string }

async function performReset(
  ctx: any,
  opts: { sessionID: string; userText: string; delivery?: string; auto?: boolean },
): Promise<ResetResult> {
  const sessionID = opts.sessionID
  const userText = opts.userText
  const delivery = opts.delivery ?? "steer"
  if (!sessionID) return { ok: false, error: "no sessionID" }

  let info: any = null
  try {
    info = await ctx.session.get({ sessionID })
  } catch (e) {
    log("get session failed", String(e))
  }
  if (!info) return { ok: false, error: "session not found" }

  const settings = readSettings()
  const rotated = await rotateAccount(ctx)
  // after credential.activate the provider/model catalog reloads asynchronously;
  // give it a moment, otherwise the first prompt can hit "Model unavailable"
  if (rotated.switched) await sleep(2500)

  const msgs = await getMessages(sessionID)
  const transcript = buildTranscript(msgs, Number(settings.maxTranscriptChars) || MAX_TRANSCRIPT_CHARS_DEFAULT)
  const account = rotated.label ?? ""
  const newTitle =
    `${info?.title ?? "Чат"} — продолжение ${new Date().toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
    })}` + (account ? ` · ${account}` : "")

  const created: any = await ctx.session.create({ title: newTitle })
  const newID: string | undefined = created?.id
  log(opts.auto ? "auto-reset created session" : "created session", {
    newID,
    newTitle,
    rotated,
    transcriptParts: transcript.count,
  })
  if (!newID) return { ok: false, error: "session.create returned no id", account }

  try {
    if (info?.model) {
      await ctx.session.switchModel({
        sessionID: newID,
        model: {
          providerID: info.model.providerID,
          id: info.model.id,
          ...(info.model.variant ? { variant: info.model.variant } : {}),
        },
      })
    }
  } catch (e) {
    log("switchModel failed", String(e))
  }
  try {
    if (info?.agent) await ctx.session.switchAgent({ sessionID: newID, agent: info.agent })
  } catch (e) {
    log("switchAgent failed", String(e))
  }

  const handoff = [
    `Продолжение работы из чата «${info?.title ?? ""}». Прошлая сессия упёрлась в лимит бесплатной модели, поэтому продолжаем в новом чате.`,
    `Ниже — история переписки (без вывода инструментов). Используй её как контекст и продолжай с того места, где мы остановились.`,
    ``,
    `--- ИСТОРИЯ ---`,
    transcript.text || "(история пуста)",
    `--- КОНЕЦ ИСТОРИИ ---`,
    ``,
    userText ? `Сообщение пользователя:\n${userText}` : `Продолжай с того места, где мы остановились.`,
  ].join("\n")

  try {
    await ctx.session.prompt({ sessionID: newID, text: handoff, delivery })
    log("prompted new session", { newID })
  } catch (e) {
    log("prompt new session failed", String(e))
    return { ok: true, sessionID: newID, account, error: String(e) }
  }
  return { ok: true, sessionID: newID, account }
}

// ---- full disable: add "-opencode-free-limit" to plugins in the global opencode.json ----
// Desktop's plugin switches only turn off a plugin's UI; the negative entry in the config unloads
// the server part as well. scripts/toggle.ps1 (in this folder) toggles the entry back.
//
// The config file is edited textually (not re-serialized) so the rest of the user's file — key
// order, formatting, comments in JSONC — stays untouched.

type ArraySpan = { open: number; close: number }

function skipString(raw: string, start: number): number {
  // start points at opening quote; returns index after closing quote
  let i = start + 1
  while (i < raw.length) {
    if (raw[i] === "\\") {
      i += 2
      continue
    }
    if (raw[i] === '"') return i + 1
    i++
  }
  return raw.length
}

function skipTrivia(raw: string, start: number): number {
  let i = start
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++
      continue
    }
    if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i)
      i = nl < 0 ? raw.length : nl + 1
      continue
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2)
      i = end < 0 ? raw.length : end + 2
      continue
    }
    break
  }
  return i
}

function findClose(raw: string, open: number): number {
  let d = 0
  let i = open
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === '"') {
      i = skipString(raw, i)
      continue
    }
    if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i)
      i = nl < 0 ? raw.length : nl + 1
      continue
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2)
      i = end < 0 ? raw.length : end + 2
      continue
    }
    if (ch === "[" || ch === "{") d++
    else if (ch === "]" || ch === "}") {
      d--
      if (d === 0) return i
    }
    i++
  }
  return -1
}

/** Find `"plugins": [ ... ]` at the top level of the JSONC document. */
function findPluginsArray(raw: string): ArraySpan | null {
  let i = 0
  let depth = 0
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i)
      i = nl < 0 ? raw.length : nl + 1
      continue
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2)
      i = end < 0 ? raw.length : end + 2
      continue
    }
    if (ch === '"') {
      const after = skipString(raw, i)
      const key = raw.slice(i + 1, after - 1)
      let k = skipTrivia(raw, after)
      if (depth === 1 && key === "plugins" && raw[k] === ":") {
        let v = skipTrivia(raw, k + 1)
        if (raw[v] === "[") {
          const close = findClose(raw, v)
          if (close > 0) return { open: v, close }
        }
      }
      i = after
      continue
    }
    if (ch === "{" || ch === "[") depth++
    else if (ch === "}" || ch === "]") depth--
    i++
  }
  return null
}

type Item = { start: number; end: number }

/** Top-level element spans between raw[open] and raw[close]. */
function arrayItems(raw: string, open: number, close: number): Item[] {
  const items: Item[] = []
  let i = open + 1
  while (i < close) {
    i = skipTrivia(raw, i)
    if (i >= close) break
    const start = i
    if (raw[i] === '"') {
      i = skipString(raw, i)
    } else if (raw[i] === "[" || raw[i] === "{") {
      const c = findClose(raw, i)
      i = c < 0 ? close : c + 1
    } else {
      while (i < close && raw[i] !== "," && !/\s/.test(raw[i])) i++
    }
    items.push({ start, end: i })
    i = skipTrivia(raw, i)
    if (raw[i] === ",") i++
  }
  return items
}

const DISABLE_ENTRY = "-opencode-free-limit"

function lineIndentBefore(raw: string, pos: number): string {
  const lineStart = raw.lastIndexOf("\n", pos - 1) + 1
  const m = /^[ \t]*/.exec(raw.slice(lineStart, pos))
  return m ? m[0] : ""
}

/** Add or remove the "-opencode-free-limit" entry inside the textual plugins array. */
function togglePluginsEntry(raw: string, mode: "add" | "remove"): string | null {
  const span = findPluginsArray(raw)
  if (!span) return null
  const items = arrayItems(raw, span.open, span.close)
  const isEntry = (it: Item) => {
    const t = raw.slice(it.start, it.end)
    if (t === `"${DISABLE_ENTRY}"`) return true
    if (t.startsWith("{") && /"package"\s*:\s*"-opencode-free-limit"/.test(t)) return true
    return false
  }

  if (mode === "add") {
    if (items.some(isEntry)) return raw
    const inner = raw.slice(span.open, span.close)
    const multiline = inner.includes("\n")
    if (items.length === 0) {
      if (!multiline) return raw.slice(0, span.open + 1) + `"${DISABLE_ENTRY}"` + raw.slice(span.close)
      const m = /\n([ \t]*)$/.exec(inner)
      const closeIndent = m ? m[1] : ""
      const itemIndent = closeIndent + "  "
      return raw.slice(0, span.open + 1) + `\n${itemIndent}"${DISABLE_ENTRY}"\n${closeIndent}` + raw.slice(span.close)
    }
    const last = items[items.length - 1]
    if (!multiline) return raw.slice(0, last.end) + `, "${DISABLE_ENTRY}"` + raw.slice(last.end)
    const closeLineStart = raw.lastIndexOf("\n", span.close - 1) + 1
    const closeOnOwnLine = raw.slice(closeLineStart, span.close).trim() === ""
    const indent = lineIndentBefore(raw, last.start)
    if (closeOnOwnLine) {
      return (
        raw.slice(0, last.end) +
        "," +
        raw.slice(last.end, closeLineStart) +
        `${indent}"${DISABLE_ENTRY}"\n` +
        raw.slice(closeLineStart)
      )
    }
    return raw.slice(0, last.end) + `,\n${indent}"${DISABLE_ENTRY}"` + raw.slice(last.end)
  }

  // ---- remove ----
  const idx = items.findIndex(isEntry)
  if (idx < 0) return raw
  const it = items[idx]
  const lineStart = raw.lastIndexOf("\n", it.start - 1) + 1
  let lineEnd = raw.indexOf("\n", it.end)
  if (lineEnd < 0) lineEnd = raw.length
  const beforeOnLine = raw.slice(lineStart, it.start)
  const afterOnLine = raw.slice(it.end, lineEnd)
  const ownLine = beforeOnLine.trim() === "" && afterOnLine.trim() === ""
  const commaAfter = skipTrivia(raw, it.end)
  const hasCommaAfter = raw[commaAfter] === ","

  if (ownLine) {
    if (hasCommaAfter && commaAfter < lineEnd + 1) {
      // comma is on the same line: drop the whole line
      return raw.slice(0, lineStart) + raw.slice(lineEnd < raw.length ? lineEnd + 1 : lineEnd)
    }
    let end = lineEnd < raw.length ? lineEnd + 1 : lineEnd
    if (hasCommaAfter) {
      // comma sits on a following line (alone)
      const commaLineEnd = raw.indexOf("\n", commaAfter)
      const tail = commaLineEnd < 0 ? raw.length : commaLineEnd
      if (raw.slice(commaAfter + 1, tail).trim() === "") {
        end = commaLineEnd < 0 ? raw.length : commaLineEnd + 1
        return raw.slice(0, lineStart) + raw.slice(end)
      }
    }
    // no comma after: drop the preceding comma (it is between the previous item and our line)
    if (idx > 0) {
      const prevEnd = items[idx - 1].end
      let c = prevEnd
      while (c < lineStart && raw[c] !== ",") c++
      if (raw[c] === ",") {
        return raw.slice(0, c) + raw.slice(c + 1, lineStart) + raw.slice(end)
      }
    }
    return raw.slice(0, lineStart) + raw.slice(end)
  }

  // inline: drop the element together with one adjacent comma
  let a = it.start
  let b = it.end
  if (hasCommaAfter) {
    b = commaAfter + 1
    if (raw[b] === " ") b++
  } else if (idx > 0) {
    const prevEnd = items[idx - 1].end
    let c = prevEnd
    while (c < it.start && raw[c] !== ",") c++
    if (raw[c] === ",") {
      a = c
      while (a > 0 && (raw[a - 1] === " " || raw[a - 1] === "\t")) a--
    }
  }
  return raw.slice(0, a) + raw.slice(b)
}

function stripJsonComments(raw: string): string {
  let out = ""
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]
    const nx = raw[i + 1]
    if (ch === '"') {
      const end = skipString(raw, i)
      out += raw.slice(i, end)
      i = end
      continue
    }
    if (ch === "/" && nx === "/") {
      const nl = raw.indexOf("\n", i)
      i = nl < 0 ? raw.length : nl
      continue
    }
    if (ch === "/" && nx === "*") {
      const end = raw.indexOf("*/", i + 2)
      i = end < 0 ? raw.length : end + 2
      continue
    }
    out += ch
    i++
  }
  return out
}

function parsesAsJson(raw: string): boolean {
  try {
    JSON.parse(stripJsonComments(raw))
    return true
  } catch {
    return false
  }
}

/** Insert a top-level "plugins": ["-opencode-free-limit"] when the config has no plugins key yet. */
function addPluginsKey(raw: string): string | null {
  const openIdx = skipTrivia(raw, 0)
  if (raw[openIdx] !== "{") return null
  const closeIdx = findClose(raw, openIdx)
  if (closeIdx < 0) return null
  const before = raw.slice(0, closeIdx)
  const trimmedEnd = before.replace(/[ \t\r\n]+$/, "")
  const trailing = before.slice(trimmedEnd.length)
  const entryText = `"plugins": [${JSON.stringify(DISABLE_ENTRY)}]`
  if (trimmedEnd.endsWith("{")) {
    if (trailing.includes("\n")) {
      const closeIndent = trailing.slice(trailing.lastIndexOf("\n") + 1)
      return raw.slice(0, trimmedEnd.length) + `\n${closeIndent}  ${entryText}` + trailing + raw.slice(closeIdx)
    }
    return trimmedEnd + entryText + trailing + raw.slice(closeIdx)
  }
  return trimmedEnd + `,\n  ${entryText}` + trailing + raw.slice(closeIdx)
}

function globalConfigFile(): string {
  return process.env.OPENCODE_CONFIG || join(homedir(), ".config", "opencode", "opencode.json")
}

function writeDisableEntry(): { ok: boolean; path?: string; error?: string } {
  const file = globalConfigFile()
  try {
    if (!existsSync(file)) return { ok: false, error: `не найден ${file}` }
    const raw = readFileSync(file, "utf8")
    let next = togglePluginsEntry(raw, "add")
    if (next == null) next = addPluginsKey(raw)
    if (next == null)
      return {
        ok: false,
        error: `не удалось найти конфиг ${file} — добавьте "-opencode-free-limit" в plugins вручную`,
      }
    if (next === raw) return { ok: true, path: file }
    if (parsesAsJson(raw) && !parsesAsJson(next))
      return {
        ok: false,
        error: `не удалось аккуратно поправить ${file} — добавьте "-opencode-free-limit" в plugins вручную`,
      }
    try {
      copyFileSync(file, file + ".bak-disable-" + Date.now())
    } catch {}
    writeFileSync(file, next)
    return { ok: true, path: file }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

const emptyInput = { type: "object", properties: {}, additionalProperties: false }

const FreeLimitRpc = Rpc.define({
  id: "opencode-free-limit",
  methods: {
    accounts: {
      input: emptyInput,
      output: {
        type: "object",
        properties: {
          active: { type: "string" },
          accounts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                id: { type: "string" },
                active: { type: "boolean" },
              },
              required: ["label", "id", "active"],
            },
          },
        },
        required: ["active", "accounts"],
      },
    },
    status: {
      input: emptyInput,
      output: {
        type: "object",
        properties: {
          autoReset: { type: "boolean" },
          active: { type: "string" },
          accountCount: { type: "number" },
        },
        required: ["autoReset", "active", "accountCount"],
      },
    },
    setAutoReset: {
      input: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { enabled: { type: "boolean" } },
        required: ["enabled"],
      },
    },
    reset: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, text: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          sessionID: { type: "string" },
          account: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok"],
      },
    },
    addAccount: {
      input: emptyInput,
      output: {
        type: "object",
        properties: {
          attemptID: { type: "string" },
          url: { type: "string" },
          instructions: { type: "string" },
        },
        required: ["attemptID", "url", "instructions"],
      },
    },
    waitAccount: {
      input: {
        type: "object",
        properties: { attemptID: { type: "string" }, timeoutMs: { type: "number" } },
        required: ["attemptID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          status: { type: "string" },
          label: { type: "string" },
          credentialID: { type: "string" },
          message: { type: "string" },
        },
        required: ["status"],
      },
    },
    disable: {
      input: emptyInput,
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, path: { type: "string" }, error: { type: "string" } },
        required: ["ok"],
      },
    },
  },
  events: {},
})

export default Plugin.define({
  id: "opencode-free-limit",
  async setup(ctx) {
    log("plugin loaded", ctx?.location?.directory ?? "")
    cleanProxyEnv()

    const resetting = new Set<string>()
    const autoHandled = new Set<string>()
    const autoInFlight = new Set<string>()
    const sessionChain = new Map<string, number>()
    const disposers: Array<() => any> = []
    let disableTimer: any = null

    // ---- RPC for the GUI half ----
    try {
      const rpcReg = await ctx.rpc.register(FreeLimitRpc, {
        accounts: async () => await accountsInfo(),
        status: async () => {
          const info = await accountsInfo()
          return { autoReset: readAutoReset(), active: info.active, accountCount: info.accounts.length }
        },
        setAutoReset: async (input: any) => {
          const enabled = !!input?.enabled
          writeAutoReset(enabled)
          log("auto-reset set", enabled)
          return { enabled }
        },
        reset: async (input: any) => {
          const sid = String(input?.sessionID ?? "")
          if (resetting.has(sid)) return { ok: false, error: "reset already in progress" }
          resetting.add(sid)
          try {
            return await performReset(ctx, {
              sessionID: sid,
              userText: String(input?.text ?? "").trim(),
              delivery: "steer",
              auto: false,
            })
          } finally {
            resetting.delete(sid)
          }
        },
        addAccount: async () => {
          const attempt: any = await ctx.integration.oauth.connect({ integrationID: "opencode", methodID: "device" })
          const d = attempt?.data ?? attempt ?? {}
          log("add-account started", d.attemptID)
          return {
            attemptID: String(d.attemptID ?? ""),
            url: String(d.url ?? ""),
            instructions: String(d.instructions ?? ""),
          }
        },
        waitAccount: async (input: any) => {
          const attemptID = String(input?.attemptID ?? "")
          const timeoutMs = Math.min(285000, Math.max(5000, Number(input?.timeoutMs ?? 270000)))
          const started = Date.now()
          let last = "pending"
          while (Date.now() - started < timeoutMs) {
            let d: any = {}
            try {
              const st: any = await ctx.integration.oauth.status({ integrationID: "opencode", attemptID })
              d = st?.data ?? st ?? {}
            } catch (e) {
              log("waitAccount status failed", String(e))
              return { status: "failed", message: "Код истёк или попытка входа отменена" }
            }
            last = String(d.status ?? "pending")
            if (last === "complete") {
              await sleep(400)
              const info = await accountsInfo()
              const active = info.accounts.find((a) => a.active)
              log("add-account complete", active?.label)
              return { status: "complete", label: active?.label ?? "", credentialID: active?.id ?? "" }
            }
            if (last === "failed") {
              return { status: "failed", message: String(d.message ?? "failed") }
            }
            await sleep(2000)
          }
          return { status: last }
        },
        disable: async () => {
          if (disableTimer) return { ok: true, path: globalConfigFile() }
          const target = globalConfigFile()
          // Give the RPC reply and the toast a moment to reach the window before the server
          // plugin is unloaded by the config watcher.
          disableTimer = setTimeout(() => {
            const res = writeDisableEntry()
            log("disable requested:", res)
          }, 1500)
          return { ok: true, path: target }
        },
      })
      if (rpcReg && typeof (rpcReg as any).dispose === "function") disposers.push(() => (rpcReg as any).dispose())
      log("rpc registered")
    } catch (e) {
      log("rpc register failed", String(e))
    }

    // ---- auto-reset hook ----
    try {
      const retryReg = await ctx.session.hook(
        "retry",
        (event: any) => {
          try {
            const err = event?.error ?? {}
            const type = String(err.type ?? err._tag ?? "")
            const msg = String(err.message ?? err.body ?? err.cause?.message ?? "")
            const freeLimit =
              type === "provider.free-limit" ||
              type.includes("free-limit") ||
              /FreeUsageLimitError|Free usage limit/i.test(msg)
            if (!freeLimit) return
            if (!readAutoReset()) return
            event.decision = { retry: false }
            if (!event.sessionID || !event.agent) return
            if (autoHandled.has(event.sessionID) || autoInFlight.has(event.sessionID)) return
            autoInFlight.add(event.sessionID)
            const chain = sessionChain.get(event.sessionID) ?? 0
            setTimeout(async () => {
              try {
                const settings = readSettings()
                const info = await accountsInfo()
                const limit = Math.max(1, Number(settings.maxAutoResetChain) || info.accounts.length)
                if (chain >= limit) {
                  log("auto-reset chain limit reached", { sessionID: event.sessionID, chain })
                  return
                }
                log("auto-reset triggered", { sessionID: event.sessionID, type, chain })
                if (resetting.has(event.sessionID)) return
                resetting.add(event.sessionID)
                try {
                  const res = await performReset(ctx, {
                    sessionID: event.sessionID,
                    userText: "",
                    delivery: "steer",
                    auto: true,
                  })
                  if (res.ok && res.sessionID) {
                    autoHandled.add(event.sessionID)
                    sessionChain.set(res.sessionID, chain + 1)
                    log("auto-reset done", { from: event.sessionID, to: res.sessionID, account: res.account })
                  }
                } finally {
                  resetting.delete(event.sessionID)
                }
              } catch (e) {
                log("auto-reset failed", String(e))
              } finally {
                autoInFlight.delete(event.sessionID)
              }
            }, 600)
          } catch (e) {
            log("retry hook error", String(e))
          }
        },
        { providerID: "opencode" },
      )
      if (retryReg && typeof (retryReg as any).dispose === "function") disposers.push(() => (retryReg as any).dispose())
    } catch (e) {
      log("retry hook register failed", String(e))
    }

    // ---- slash command ----
    try {
      const commandReg = await ctx.command.transform((editor) => {
        editor.add({
          name: "reset-limit",
          description:
            "Сбросить лимит бесплатной модели: сменить аккаунт и продолжить работу в новом чате с переносом истории",
          execute: async (input: any) => {
            const sessionID = input?.sessionID
            const userText = String(input?.prompt?.text ?? "").trim()
            const delivery = input?.delivery ?? "steer"
            log("command invoked", { sessionID, hasText: !!userText })
            if (!sessionID) return
            if (resetting.has(sessionID)) {
              log("command skipped: reset already in progress", sessionID)
              return
            }
            resetting.add(sessionID)
            try {
              await performReset(ctx, { sessionID, userText, delivery, auto: false })
            } finally {
              resetting.delete(sessionID)
            }
          },
        })
      })
      if (commandReg && typeof (commandReg as any).dispose === "function")
        disposers.push(() => (commandReg as any).dispose())
    } catch (e) {
      log("command transform failed", String(e))
    }

    return async () => {
      if (disableTimer) {
        // if the timer is still pending the plugin was unloaded for another reason: drop it
        clearTimeout(disableTimer)
        disableTimer = null
      }
      for (const dispose of disposers.reverse()) {
        try {
          await dispose()
        } catch {}
      }
      log("plugin unloaded")
    }
  },
})
