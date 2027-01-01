import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { execFileSync } from "node:child_process"
import { appendFileSync, copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  clampRecoveryMs,
  computeCooldown,
  describeHint,
  learnedWindowMs,
  normalizeCooldownMode,
  parseResetHint,
  type CooldownEntry,
  type ErrorLike,
  type ResetHint,
} from "./cooldown.ts"
import { collectUsage, formatUsage } from "./usage.ts"

// OpenCode Free Unlimited — server half (same folder as init.ts / tui.tsx / plugin.toml).
//
// What it does
//   same-chat mode      when the free limit fires, the plugin marks the account as cooling, switches to
//                        the next preferred account, gives the chat a fresh native session affinity
//                        (the gateway limit is tied to x-opencode-session / x-session-affinity) and
//                        retries the request right in the same chat. If that fails after a few attempts
//                        it falls back to the continuation chat below.
//   /reset-limit [text] manual reset: same-chat continuation when `singleChat` is on (default), or a
//                        continuation chat with a compact handoff brief (smart handoff, bounded size)
//                        when `singleChat` is off. Also keeps the old flow as automatic fallback.
//   auto-reset           a retry hook watches for provider.free-limit on the opencode provider and runs
//                        the flow automatically (toggle in auto-reset.json / GUI).
//   RPC opencode-free-limit — used by the GUI/TUI halves:
//                        accounts, status, setAutoReset, reset, rotate, brief, context, addAccount,
//                        waitAccount, disable, getSettings, setSettings, usage.
//
// Everything is local: plugin API + the local OpenCode service HTTP API (Basic auth from service.json).

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const LOG_PATH = join(PLUGIN_DIR, "reset-limit.log")
const AUTO_FILE = join(PLUGIN_DIR, "auto-reset.json")
const SETTINGS_FILE = join(PLUGIN_DIR, "settings.json")
const STATE_FILE = join(PLUGIN_DIR, "state.json")
const BRIEF_FILE = join(PLUGIN_DIR, "last-handoff.md")
const HANDOFF_BUDGET_DEFAULT = 24000
const HANDOFF_BUDGET_MIN = 4000
const HANDOFF_BUDGET_MAX = 110000
const COOLDOWN_DEFAULT_MINUTES = 480
const COOLDOWN_MAX_MINUTES = 1440
const SAME_CHAT_MAX_RETRIES = 3
const LOCAL_NO_PROXY = ["127.0.0.1", "localhost", "::1"]

type PluginSettings = {
  /** Preferred rotation order (account labels / emails). Unknown labels go after them in API order. */
  accountOrder?: string[]
  /** Credential ids that must be ignored (e.g. a stale login of an account that has a newer one). */
  skipCredentials?: string[]
  /** Upper bound for the handoff brief (characters) written into the continuation chat. Default 24000. */
  handoffBudgetChars?: number
  /** Include `git status` + `git diff --stat` of the session directory into the brief. Default true. */
  includeGitStatus?: boolean
  /** Continue in the same chat on a free limit: rotate the account, fresh session affinity, retry. Default true. */
  singleChat?: boolean
  /** Show a system notification when the plugin continues after a reset. Default true. */
  notifyOnReset?: boolean
  /** GUI language: "auto" (follow OpenCode) or a locale id such as "en", "ru", "de", "es", "zh". */
  language?: string
  /** Heuristic account cooldown after a free limit, minutes (used when no reliable reset time is known). Default 480, 0 = off. */
  cooldownMinutes?: number
  /** How the cooldown is chosen: "smart" (default: reset hint / daily time / learned window / estimate),
   *  "learned" (explicit hints + learned window + estimate, without reusing a remembered daily time),
   *  "estimate" (fixed cooldownMinutes only), "off". */
  cooldownMode?: "smart" | "learned" | "estimate" | "off"
  /** Legacy (v2.0–2.1) transcript cap; kept only for backwards compatibility. */
  maxTranscriptChars?: number
  /** How many automatic resets may chain from one chat (defaults to the number of accounts). */
  maxAutoResetChain?: number
}

type PublicSettings = {
  handoffBudgetChars: number
  includeGitStatus: boolean
  maxAutoResetChain: number
  accountOrder: string[]
  skipCredentials: string[]
  singleChat: boolean
  notifyOnReset: boolean
  language: string
  cooldownMinutes: number
  cooldownMode: "smart" | "learned" | "estimate" | "off"
}

const HANDOFF_BUDGET_CHOICES = [12000, 24000, 48000]

// ---- runtime state (state.json): account cooldowns + per-chat session affinity overrides ----------

type AffinityEntry = { affinity: string; createdAt: number; account?: string; rotations: number }
type RecoveryEntry = { windowMs: number; at: number }
type RuntimeState = {
  cooldowns?: Record<string, CooldownEntry>
  /** Learned per-account recovery windows (ms between a free limit and the next successful answer). */
  recovery?: Record<string, RecoveryEntry>
  affinity?: Record<string, AffinityEntry>
}

function readState(): RuntimeState {
  try {
    if (!existsSync(STATE_FILE)) return {}
    const j = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    return j && typeof j === "object" ? (j as RuntimeState) : {}
  } catch (e) {
    log("state.json read failed", String(e))
    return {}
  }
}

function writeState(state: RuntimeState) {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8")
  } catch (e) {
    log("state.json write failed", String(e))
  }
}

function cooldownConfigMinutes(settings: PluginSettings): number {
  const minutes = Number(settings.cooldownMinutes)
  if (Number.isFinite(minutes) && minutes >= 0) return Math.min(COOLDOWN_MAX_MINUTES, Math.round(minutes))
  return COOLDOWN_DEFAULT_MINUTES
}

/** Record that `label` has just answered successfully after a free limit: the observed gap becomes
 *  the account's learned recovery window (kept in state.recovery, separate from the active cooldown). */
function learnRecovery(label: string, since: number | null, now = Date.now()): RecoveryEntry | null {
  if (!label || !since || since >= now) return null
  const gap = now - since
  if (gap < 30 * 60_000) return null // same-burst retry is not a recovery sample
  const st = readState()
  const recovery = st.recovery && typeof st.recovery === "object" ? { ...st.recovery } : {}
  const entry: RecoveryEntry = { windowMs: clampRecoveryMs(gap), at: now }
  recovery[label] = entry
  writeState({ ...st, recovery })
  return entry
}

function clearAccountCooldown(label: string) {
  if (!label) return
  const st = readState()
  if (!st.cooldowns || !st.cooldowns[label]) return
  const cooldowns = { ...st.cooldowns }
  delete cooldowns[label]
  writeState({ ...st, cooldowns })
}

/** Record that `label` just hit the free limit. Decision logic lives in cooldown.ts (unit-tested). */
function markAccountLimited(
  label: string,
  settings: PluginSettings,
  ev: { error?: ErrorLike | null; hint?: ResetHint | null; gapHours?: number } = {},
  now = Date.now(),
): CooldownEntry | null {
  if (!label) return null
  const st = readState()
  const cooldowns = st.cooldowns && typeof st.cooldowns === "object" ? st.cooldowns : {}
  const prev = cooldowns[label]
  const entry = computeCooldown({
    mode: normalizeCooldownMode(settings.cooldownMode),
    cooldownMinutes: cooldownConfigMinutes(settings),
    prev,
    error: ev.error ?? null,
    hint: ev.hint,
    gapHours: ev.gapHours,
    learnedWindowMs: st.recovery?.[label]?.windowMs,
    // The plain OpenCode free-limit refusal means "today's free messages are used up";
    // Console meters reset at 00:00 UTC, so use the daily-UTC window instead of 8 h.
    dailyUtc:
      /free-limit/i.test(String((ev.error as any)?.type ?? "")) ||
      /FreeUsageLimit/i.test(String((ev.error as any)?.message ?? "")),
    now,
  })
  // Drop long-expired entries so the file does not grow forever, but keep recently expired ones:
  // their `probeFails`/`fails` history is what makes the 8 h -> 16 h -> 24 h backoff work after
  // the first probe. Only entries expired for more than 7 days are removed.
  const keepExpiredMs = 7 * 24 * 3600_000
  for (const key of Object.keys(cooldowns)) {
    const e = cooldowns[key]
    const expired = e && (e.until ? e.until <= now : true)
    const keepUntil = Math.max(Number(e?.until) || 0, Number(e?.learnedAt) || 0)
    if (!e || (key !== label && expired && now - keepUntil > keepExpiredMs)) delete cooldowns[key]
  }
  cooldowns[label] = entry
  writeState({ ...st, cooldowns })
  return entry
}

function cooldownInfo(label: string, now = Date.now()) {
  const entry = readState().cooldowns?.[label]
  const until = Math.max(0, Number(entry?.until) || 0)
  const cooling = until > now
  return {
    cooling,
    cooldownUntil: cooling ? until : 0,
    cooldownLeftMin: cooling ? Math.max(1, Math.ceil((until - now) / 60_000)) : 0,
    fails: Math.max(0, Number(entry?.fails) || 0),
    cooldownSource: entry?.source ?? "",
    hintUntil: Math.max(0, Number(entry?.hintUntil) || 0),
  }
}

// Native OpenCode session-ID format (packages/schema/src/identifier.ts, descending):
// "ses_" + 12 hex chars of ~(ms * 0x1000 + counter) + 14 base62 random chars. The gateway accepts
// only native-format values in the affinity headers (a random `ses_...` string gets 429 free-limit).
let idLastTime = 0
let idCounter = 0
const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

function newNativeAffinity(now = Date.now()): string {
  if (now > idLastTime) {
    idLastTime = now
    idCounter = 0
  }
  if (idCounter === 0xfff) {
    idLastTime++
    idCounter = 0
  }
  idCounter++
  const current = BigInt(idLastTime) * 0x1000n + BigInt(idCounter)
  const value = ~current
  let time = ""
  for (let i = 0; i < 6; i++) {
    time += Number((value >> BigInt(40 - 8 * i)) & 0xffn).toString(16).padStart(2, "0")
  }
  const bytes = new Uint8Array(14)
  if (typeof globalThis.crypto?.getRandomValues === "function") globalThis.crypto.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  let tail = ""
  for (let i = 0; i < bytes.length; i++) tail += ID_CHARS[bytes[i] % 62]
  return "ses_" + time + tail
}

function pruneAffinity(affinity: Record<string, AffinityEntry>, now = Date.now()): Record<string, AffinityEntry> {
  const entries = Object.entries(affinity)
    .filter(([, v]) => v && typeof v.affinity === "string" && v.affinity)
    .sort((a, b) => (Number(b[1].createdAt) || 0) - (Number(a[1].createdAt) || 0))
    .slice(0, 300)
  const out: Record<string, AffinityEntry> = {}
  const maxAge = 30 * 24 * 3600_000
  for (const [key, value] of entries) {
    if (value.createdAt && now - value.createdAt > maxAge) continue
    out[key] = value
  }
  return out
}

/** Give a chat a fresh native session affinity so the gateway treats it as a new session. */
async function refreshSessionAffinity(
  ctx: any,
  sessionID: string,
  account?: string,
): Promise<{ key: string; affinity: string } | null> {
  let info: any = null
  try {
    info = await ctx.session.get({ sessionID })
  } catch (e) {
    log("refreshSessionAffinity: session.get failed", String(e))
  }
  if (!info) return null
  // Keyed by the ORIGINAL affinity value (parentID ?? fork.sessionID ?? id): children and forks of
  // this chat carry the same original affinity in their headers, so they get the override too.
  const key = String(info.parentID ?? info.fork?.sessionID ?? info.id ?? sessionID)
  const st = readState()
  const affinity = st.affinity && typeof st.affinity === "object" ? { ...st.affinity } : {}
  const prev = affinity[key]
  const fresh = newNativeAffinity()
  affinity[key] = {
    affinity: fresh,
    createdAt: Date.now(),
    account: account ?? prev?.account ?? "",
    rotations: (Number(prev?.rotations) || 0) + 1,
  }
  writeState({ ...st, affinity: pruneAffinity(affinity) })
  log("session affinity refreshed", { key, affinity: fresh, account: account ?? "" })
  return { key, affinity: fresh }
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
    expires?: number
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
  const res = await fetch(svc.url + path, {
    headers: { authorization: svc.auth, accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw new Error(`${res.status} GET ${path}`)
  return await res.json()
}

async function serverJson(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; status: number; data?: any }> {
  const svc = serviceAuth()
  if (!svc) return { ok: false, status: 0 }
  try {
    const res = await fetch(svc.url + path, {
      method,
      headers: {
        authorization: svc.auth,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    })
    let data: any = null
    try {
      const txt = await res.text()
      if (txt) data = JSON.parse(txt)
    } catch {}
    return { ok: res.ok, status: res.status, data }
  } catch {
    return { ok: false, status: 0 }
  }
}

async function getContextItems(sessionID: string): Promise<any[] | null> {
  const r = await serverJson("GET", `/api/session/${encodeURIComponent(sessionID)}/context`)
  if (!r.ok) return null
  const d = Array.isArray(r.data) ? r.data : r.data?.data
  return Array.isArray(d) ? d : null
}

async function getHandoffEntry(sessionID: string): Promise<string> {
  const r = await serverJson(
    "GET",
    `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries`,
  )
  if (!r.ok) return ""
  const body = r.data
  const arr = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
  const entry = arr.find((e: any) => e && e.key === HANDOFF_KEY)
  if (!entry) return ""
  return typeof entry.value === "string" ? entry.value : JSON.stringify(entry.value ?? "")
}

async function putHandoffEntry(sessionID: string, doc: string): Promise<boolean> {
  const r = await serverJson(
    "PUT",
    `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/${encodeURIComponent(HANDOFF_KEY)}`,
    { value: doc },
  )
  return r.ok
}

function gitStatusSummary(dir?: string): string {
  if (!dir) return ""
  const run = (args: string[]): string => {
    try {
      const out = execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf8",
        timeout: 2500,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      })
      return String(out ?? "").trim()
    } catch {
      return ""
    }
  }
  const status = run(["status", "--short", "--branch"])
  if (!status) return ""
  const stat = run(["diff", "--stat"])
  return [status, stat ? `\n# git diff --stat\n${stat}` : ""].join("").trim()
}

async function listCreds(): Promise<Cred[]> {
  const parsed = await serverGet("/api/credential")
  const data = Array.isArray(parsed) ? parsed : parsed?.data
  return Array.isArray(data) ? (data as Cred[]) : []
}

function readCooldownMode(s: PluginSettings): PublicSettings["cooldownMode"] {
  return normalizeCooldownMode(s.cooldownMode)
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

function normalizeLanguage(value: unknown): string {
  const v = String(value ?? "").trim()
  if (v === "auto") return "auto"
  return /^[a-z]{2}(?:-[A-Za-z]+)?$/.test(v) ? v : "auto"
}

function effectiveSettings(s: PluginSettings): PublicSettings {
  const budget = Number(s.handoffBudgetChars)
  const cooldown = Number(s.cooldownMinutes)
  return {
    handoffBudgetChars:
      Number.isFinite(budget) && budget >= HANDOFF_BUDGET_MIN && budget <= HANDOFF_BUDGET_MAX
        ? Math.round(budget)
        : HANDOFF_BUDGET_DEFAULT,
    includeGitStatus: s.includeGitStatus !== false,
    maxAutoResetChain:
      Number.isFinite(Number(s.maxAutoResetChain)) && Number(s.maxAutoResetChain) > 0
        ? Math.min(50, Math.round(Number(s.maxAutoResetChain)))
        : 0,
    accountOrder: Array.isArray(s.accountOrder) ? s.accountOrder.map(String) : [],
    skipCredentials: Array.isArray(s.skipCredentials) ? s.skipCredentials.map(String) : [],
    singleChat: s.singleChat !== false,
    notifyOnReset: s.notifyOnReset !== false,
    language: normalizeLanguage(s.language),
    cooldownMinutes:
      Number.isFinite(cooldown) && cooldown >= 0
        ? Math.min(COOLDOWN_MAX_MINUTES, Math.round(cooldown))
        : COOLDOWN_DEFAULT_MINUTES,
    cooldownMode: readCooldownMode(s),
  }
}

function writeSettingsPatch(patch: Partial<PluginSettings>): PluginSettings {
  let current: any = {}
  try {
    if (existsSync(SETTINGS_FILE)) current = JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) || {}
  } catch {
    current = {}
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) current = {}
  const next = { ...current, ...patch }
  for (const k of Object.keys(next)) {
    if (k === "maxAutoResetChain" && !next[k]) delete next[k]
  }
  const order = [
    "accountOrder",
    "skipCredentials",
    "singleChat",
    "notifyOnReset",
    "language",
    "cooldownMode",
    "cooldownMinutes",
    "handoffBudgetChars",
    "includeGitStatus",
    "maxAutoResetChain",
    "maxTranscriptChars",
  ]
  const sorted: any = {}
  for (const k of order) if (k in next) sorted[k] = next[k]
  for (const k of Object.keys(next)) if (!(k in sorted)) sorted[k] = next[k]
  try {
    writeFileSync(SETTINGS_FILE, JSON.stringify(sorted, null, 2) + "\n", "utf8")
  } catch (e) {
    log("writeSettings failed", String(e))
  }
  return sorted
}

function writeAutoReset(enabled: boolean) {
  try {
    writeFileSync(AUTO_FILE, JSON.stringify({ enabled }, null, 2) + "\n")
  } catch (e) {
    log("writeAutoReset failed", String(e))
  }
}

// Make sure OpenCode's own local service calls bypass any configured proxy. Proxy variables
// (HTTP_PROXY / HTTPS_PROXY / ALL_PROXY) are never removed or modified: other providers may need
// them, and the free gateway quota is per account, not per IP.
function ensureLocalNoProxy() {
  const current = process.env.NO_PROXY ?? process.env.no_proxy ?? ""
  const items = current
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  for (const host of LOCAL_NO_PROXY) if (!items.includes(host)) items.push(host)
  const merged = items.join(",")
  if (merged !== current) {
    process.env.NO_PROXY = merged
    process.env.no_proxy = merged
    log("NO_PROXY ensured for local OpenCode service:", merged)
  }
}

function accountKey(c: Cred): string {
  return c.value?.metadata?.accountID || c.id
}

function accountLabel(c: Cred): string {
  return c.label || c.value?.metadata?.email || c.id
}

/** Freshness of a login: later access-token expiry means a later (re)login. Credentials without
 *  `expires` keep freshness 0, so the old first-seen behaviour stays for unusual providers. */
function credFreshness(c: Cred): number {
  const expires = Number(c.value?.expires)
  return Number.isFinite(expires) && expires > 0 ? expires : 0
}

function accountList(creds: Cred[], settings: PluginSettings): Cred[] {
  const skip = new Set(settings.skipCredentials ?? [])
  const order = settings.accountOrder ?? []
  const oauth = creds.filter(
    (c) => c.integrationID === "opencode" && c.value?.type === "oauth" && !!c.value?.access && !skip.has(c.id),
  )
  // One credential per OpenCode account (same accountID = same account). Duplicate logins are
  // common after re-auth: keep the freshest one (latest access-token expiry), never the oldest.
  const byAccount = new Map<string, Cred>()
  for (const c of oauth) {
    const acc = accountKey(c)
    const current = byAccount.get(acc)
    if (!current || credFreshness(c) >= credFreshness(current)) byAccount.set(acc, c)
  }
  return [...byAccount.values()].sort((a, b) => {
    const ia = order.indexOf(accountLabel(a))
    const ib = order.indexOf(accountLabel(b))
    return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib)
  })
}

type AccountInfo = {
  label: string
  id: string
  active: boolean
  cooling: boolean
  cooldownUntil: number
  cooldownLeftMin: number
  fails: number
  cooldownSource: string
  hintUntil: number
}

type NoticeKind = "all-cooling" | "retry-limit" | "retry-failed"
type Notice = {
  id: string
  kind: NoticeKind
  sessionID: string
  at: number
  total: number
  ready: number
  cooling: number
  nearestLabel: string
  nearestUntil: number
  message?: string
}

async function accountsInfo(): Promise<{ active: string; accounts: AccountInfo[] }> {
  const creds = (await listCreds()).filter((c) => c.integrationID === "opencode")
  const active = creds.find((c) => c.active)
  const activeAcc = active ? accountKey(active) : ""
  const now = Date.now()
  const accounts = accountList(creds, readSettings()).map((a) => {
    const label = accountLabel(a)
    return {
      label,
      id: a.id,
      active: accountKey(a) === activeAcc,
      ...cooldownInfo(label, now),
    }
  })
  return { active: active ? accountLabel(active) : "", accounts }
}

/** Currently active OpenCode account (label is what the cooldown tracker and UI use as key). */
async function activeAccount(): Promise<{ label: string; id: string; key: string } | null> {
  try {
    const creds = (await listCreds()).filter((c) => c.integrationID === "opencode")
    const active = creds.find((c) => c.active)
    if (!active) return null
    return { label: accountLabel(active), id: active.id, key: accountKey(active) }
  } catch (e) {
    log("activeAccount failed", String(e))
    return null
  }
}

// Rotate to the next account preferring ones whose heuristic cooldown has passed.
// If every account is cooling, pick the one whose cooldown ends soonest (least recently limited).
async function rotateAccount(ctx: any): Promise<{ label?: string; id?: string; switched: boolean }> {
  try {
    const settings = readSettings()
    const creds = (await listCreds()).filter((c) => c.integrationID === "opencode")
    const accounts = accountList(creds, settings)
    if (accounts.length === 0) return { switched: false }

    const active = creds.find((c) => c.active)
    const activeAcc = active ? accountKey(active) : ""

    const now = Date.now()
    const idx = accounts.findIndex((c) => accountKey(c) === activeAcc)
    // candidates in rotation order, starting right after the active account (active goes last)
    const cands: Cred[] = []
    if (idx < 0) cands.push(...accounts)
    else for (let k = 1; k <= accounts.length; k++) cands.push(accounts[(idx + k) % accounts.length])

    const infoFor = (c: Cred) => cooldownInfo(accountLabel(c), now)
    let next = cands.find((c) => !infoFor(c).cooling)
    if (!next) {
      // all cooling: prefer a non-active account, then the earliest cooldown end
      const pool = cands.filter((c) => accountKey(c) !== activeAcc)
      const sorted = (pool.length ? pool : cands).slice().sort((a, b) => {
        const ua = infoFor(a).cooldownUntil || Number.MAX_SAFE_INTEGER
        const ub = infoFor(b).cooldownUntil || Number.MAX_SAFE_INTEGER
        return ua - ub
      })
      next = sorted[0]
      if (next) log("rotate: all accounts cooling, picking earliest cooldown end", accountLabel(next), infoFor(next).cooldownUntil)
    }
    if (!next) return { switched: false }
    if (accountKey(next) === activeAcc || next.active) {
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

// ---- smart handoff (pure helpers; unit-tested) ------------------------------------------------
//
// The continuation chat receives a compact brief stored as a session instruction entry
// (`<context key="opencode-free-limit.handoff">`) instead of a huge user message with the whole
// transcript. The brief is rebuilt on every reset from:
//   - the previous brief (goal + state + file list), if this chat is already a continuation;
//   - OpenCode's latest native compaction summary (when the source chat was compacted);
//   - text turns after that compaction, newest first, within the remaining budget;
//   - the working set of files touched by tools + `git status` of the session directory.
// Result: a fixed-size brief (default 24 000 chars) that does not grow from reset to reset and does
// not multiply the context on the first request of the new chat.

const HANDOFF_KEY = "opencode-free-limit.handoff"
const HANDOFF_TITLE = "# Конспект предыдущей работы (OpenCode Free Unlimited)"
const SEC_GOAL = "Цель и ключевой контекст"
const SEC_STATE = "Состояние работы"
const SEC_TURNS = "Последние сообщения"
const SEC_FILES = "Файлы, с которыми работали"
const SEC_GIT = "Рабочая копия"

type Turn = { role: "user" | "assistant"; text: string }
type ExtractedContext = { compaction: string; turns: Turn[]; files: string[] }

function clipText(text: string, max: number, mode: "head" | "tail" | "middle" = "head"): string {
  const t = String(text ?? "")
  if (max <= 0) return ""
  if (t.length <= max) return t
  const marker = "\n…(сокращено)…\n"
  if (max <= marker.length + 40) return t.slice(0, Math.max(0, max - 1)) + "…"
  const keep = max - marker.length
  if (mode === "tail") return marker + t.slice(t.length - keep)
  if (mode === "middle") {
    const head = Math.floor(keep * 0.6)
    return t.slice(0, head) + marker + t.slice(t.length - (keep - head))
  }
  return t.slice(0, keep) + marker
}

function isHandoffArtifactText(text: string): boolean {
  const t = String(text ?? "").trim()
  if (!t) return false
  if (t.startsWith(HANDOFF_TITLE)) return true
  if (t.includes("--- ИСТОРИЯ ---") && t.includes("--- КОНЕЦ ИСТОРИИ ---")) return true
  return false
}

function handoffMeta(m: any): any {
  const md = m?.metadata
  if (!md || typeof md !== "object") return null
  return md["opencode-free-limit"] ?? md["opencode-free-limit.handoff"] ?? null
}

function isNoiseUserMessage(m: any): boolean {
  const meta = handoffMeta(m)
  if (meta && typeof meta === "object" && (meta.kind === "continue" || meta.kind === "inline")) return true
  if (meta && typeof meta === "string" && meta === "handoff") return true
  return isHandoffArtifactText(String(m?.text ?? ""))
}

function extractToolFiles(items: any[]): string[] {
  const order: string[] = []
  const seen = new Set<string>()
  const add = (v: any) => {
    if (typeof v !== "string") return
    const p = v.trim()
    if (!p || p.length > 400 || p.includes("\n")) return
    if (seen.has(p)) return
    seen.add(p)
    order.push(p)
  }
  for (const m of items) {
    if (!m || m.type !== "assistant" || !Array.isArray(m.content)) continue
    for (const p of m.content) {
      if (!p || p.type !== "tool") continue
      const input = p?.state?.input
      if (!input || typeof input !== "object") continue
      for (const k of ["filePath", "file_path", "path"]) add((input as any)[k])
      if (
        typeof (input as any).input === "string" &&
        /^\*\*\* (Begin Patch|Add File|Update File|Delete File)/m.test((input as any).input)
      ) {
        for (const line of (input as any).input.split("\n")) {
          const mm =
            /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line) || /^\*\*\* Move to: (.+)$/.exec(line)
          if (mm) add(mm[1])
        }
      }
    }
  }
  return order
}

function extractContextState(items: any[]): ExtractedContext {
  const list = Array.isArray(items) ? items : []
  let compaction = ""
  let lastCompaction = -1
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
    if (m && m.type === "compaction" && m.status !== "failed") {
      const s = String(m.summary ?? "").trim()
      if (s) {
        compaction = s
        lastCompaction = i
      }
    }
  }
  const turns: Turn[] = []
  for (let i = lastCompaction + 1; i < list.length; i++) {
    const m = list[i]
    if (!m || typeof m !== "object") continue
    if (m.type === "user") {
      if (isNoiseUserMessage(m)) continue
      const t = String(m.text ?? "").trim()
      if (t) turns.push({ role: "user", text: t })
    } else if (m.type === "assistant") {
      const content = Array.isArray(m.content) ? m.content : []
      const t = content
        .filter((p: any) => p && p.type === "text" && typeof p.text === "string" && p.text.trim())
        .map((p: any) => String(p.text).trim())
        .join("\n")
        .trim()
      if (t) turns.push({ role: "assistant", text: t })
    }
  }
  return { compaction, turns, files: extractToolFiles(list) }
}

function parseHandoffDoc(doc: string): Record<string, string> {
  const out: Record<string, string> = {}
  const text = String(doc ?? "")
  const re = /^## § (.+)$/gm
  const matches: { title: string; start: number; end: number }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) matches.push({ title: m[1].trim(), start: m.index, end: re.lastIndex })
  for (let i = 0; i < matches.length; i++) {
    const bodyStart = matches[i].end
    const bodyEnd = i + 1 < matches.length ? matches[i + 1].start : text.length
    const body = text.slice(bodyStart, bodyEnd).trim()
    // stop at the trailing instruction if it was appended after the last sections
    out[matches[i].title] = body.replace(/\n+Продолжай с последнего сообщения пользователя[\s\S]*$/u, "").trim()
  }
  return out
}

function parseFileList(section: string): string[] {
  const out: string[] = []
  for (const line of String(section ?? "").split("\n")) {
    const m = /^\s*[-*]\s+(?:`([^`]+)`|(.+?))\s*$/.exec(line)
    const v = (m?.[1] ?? m?.[2] ?? "").trim()
    if (v && !v.startsWith("…") && !v.startsWith("(ещё") && v.length <= 400) out.push(v)
  }
  return out
}

function shortenPath(p: string, dir: string): string {
  if (!dir) return p
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "")
  const d = norm(dir)
  const q = norm(p)
  if (d && q.toLowerCase().startsWith(d.toLowerCase() + "/")) return q.slice(d.length + 1)
  return p
}

/** Pull the "## Objective" block out of an OpenCode compaction summary to use as the goal. */
function extractGoalFromSummary(summary: string): string {
  const text = String(summary ?? "")
  if (!text) return ""
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^#{1,3}\s+(Objective|Goal|Цель)\b/i.test(l))
  if (start < 0) return ""
  const out: string[] = []
  for (let i = start + 1; i < lines.length && out.length < 6; i++) {
    const l = lines[i]
    if (/^#{1,3}\s+/.test(l)) break
    if (!l.trim()) {
      if (out.length) break
      continue
    }
    out.push(l.replace(/^\s*[-*]\s*/, "").trim())
  }
  const g = out.join(" ").trim()
  if (!g || g.length < 12) return ""
  return g.length > 260 ? g.slice(0, 260).replace(/\s+\S*$/, "") + "…" : g
}

/** For long summaries keep the tail (where the current state / next steps usually live). */
function extractActionFromSummary(summary: string): string {
  const text = String(summary ?? "")
  if (text.length < 4000) return ""
  const re =
    /\n#{1,3}\s+(Next\s+(?:Steps?|Move)|Immediate\s+Next|Current\s+Work|Now|Action|Pending|TODO|Дальше|Следующие\s+шаги|Текущая\s+работа)\b/im
  const m = re.exec(text)
  if (!m) return ""
  const start = m.index
  if (text.length - start < 300) return ""
  const tail = text.slice(start).trim()
  return tail.length > 8000 ? tail.slice(0, 8000) : tail
}


type HandoffBuildInput = {
  title: string
  account: string
  prevDoc: string
  compaction: string
  turns: Turn[]
  files: string[]
  gitStatus: string
  budget: number
  projectDir?: string
  now?: Date
}

type HandoffBuildResult = {
  doc: string
  chars: number
  tokensEst: number
  sections: { goal: boolean; state: boolean; turns: number; files: number; git: boolean }
}

function buildHandoffDoc(input: HandoffBuildInput): HandoffBuildResult {
  const budget = Math.max(
    HANDOFF_BUDGET_MIN,
    Math.min(HANDOFF_BUDGET_MAX, Math.floor(Number(input.budget) || HANDOFF_BUDGET_DEFAULT)),
  )
  const prev = parseHandoffDoc(input.prevDoc)
  const prevGoal = (prev[SEC_GOAL] ?? "").trim()
  const prevState = (prev[SEC_STATE] ?? "").trim()
  const prevFiles = parseFileList(prev[SEC_FILES] ?? "")
  const rawPrev = String(input.prevDoc ?? "").trim()
  const prevLegacy = rawPrev && Object.keys(prev).length === 0 ? rawPrev : ""

  const overhead = Math.min(1200, Math.floor(budget * 0.08))
  const goalCap = Math.min(3500, Math.floor(budget * 0.2))
  const stateCap = Math.min(12000, Math.floor(budget * 0.5))
  const filesCap = Math.min(1400, Math.floor(budget * 0.08))
  const gitCap = Math.min(1300, Math.floor(budget * 0.07))

  const safeTitle = clipText(String(input.title || "без названия").replace(/\s+/g, " ").trim(), 140, "middle")

  let goal = String(prevGoal ?? "").trim()
  // drop the placeholder goals generated when only a compaction summary was available
  if (/^Продолжение чата «.*»: цель и состояние — в разделе/u.test(goal)) goal = ""
  if (!goal) {
    const compactGoal = extractGoalFromSummary(input.compaction)
    if (compactGoal) goal = compactGoal
    else if (input.compaction) goal = `Продолжение чата «${safeTitle}». Суть задачи — в разделе «${SEC_STATE}» (начало сводки).`
    else {
      const lastUser = [...input.turns].reverse().find((t) => t.role === "user")?.text ?? ""
      goal = lastUser ? clipText(lastUser.replace(/\s+/g, " ").trim(), 800, "head") : `Чат «${safeTitle}»`
    }
  }
  goal = clipText(goal, goalCap, "head")

  let state = String(input.compaction ?? "").trim()
  if (!state) state = prevState || prevLegacy
  // Compaction summary is a structured document (Objective … Current Work / Next Move): keep its
  // head and tail, the middle is the most redundant part.
  state = state ? clipText(state, stateCap, "middle") : ""

  const fileList: string[] = []
  const seenFiles = new Set<string>()
  const pushFile = (p: string) => {
    const rel = shortenPath(p, input.projectDir ?? "")
    const inside = rel !== p
    let v = rel
    let candidate = rel
    if (!inside) {
      // outside the project: prefer path relative to the home directory, then the bare name
      const home = homedir()
      const norm = (s: string) => s.replace(/\\/g, "/")
      const hp = norm(home).replace(/\/+$/, "").toLowerCase()
      const np = norm(p)
      if (np.toLowerCase().startsWith(hp + "/")) candidate = "~/" + np.slice(hp.length + 1)
      else candidate = p.split(/[\\/]/).filter(Boolean).slice(-2).join("/")
      v = candidate
    }
    if (!v) return
    const key = v.toLowerCase()
    if (seenFiles.has(key)) return
    seenFiles.add(key)
    fileList.push(v)
  }
  for (const f of input.files) pushFile(f)
  for (const f of prevFiles) pushFile(f)
  let filesText = ""
  {
    const lines: string[] = []
    let used = 0
    const maxLines = 25
    for (const f of fileList) {
      if (lines.length >= maxLines) break
      const line = "- " + clipText(f, 240, "middle")
      if (used + line.length + 1 > filesCap) break
      lines.push(line)
      used += line.length + 1
    }
    if (fileList.length > lines.length) lines.push(`- … ещё ${fileList.length - lines.length}`)
    filesText = lines.join("\n")
  }

  let git = String(input.gitStatus ?? "").trim()
  git = git ? clipText(git, gitCap, "head") : ""

  const now = input.now ?? new Date()
  const dateStr =
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ` +
    `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`

  const header = [
    HANDOFF_TITLE,
    "",
    `Этот чат — продолжение чата «${safeTitle}». Прошлая сессия упёрлась в бесплатный лимит, аккаунт сменён${input.account ? ` (${input.account})` : ""}.`,
    `Ниже — компактный конспект предыдущей работы вместо старой переписки; он не дублируется в сообщениях. Продолжай задачу с того места, где она остановилась.`,
    `Если не хватает деталей (содержимое файлов, точные правки, вывод команд) — перечитай файлы на диске или переспроси пользователя; не выдумывай.`,
    `Передано: ${dateStr}. Файлы на диске не менялись; состояние рабочей копии — в разделе «${SEC_GIT}», если он есть.`,
  ].join("\n")
  const footer = "Продолжай с последнего сообщения пользователя; если нового сообщения нет — выполни последнюю задачу из конспекта."

  const build = (turnsText: string): string => {
    const parts: string[] = [header, "", `## § ${SEC_GOAL}`, goal]
    if (state) parts.push("", `## § ${SEC_STATE}`, state)
    if (turnsText) parts.push("", `## § ${SEC_TURNS}`, turnsText)
    if (filesText) parts.push("", `## § ${SEC_FILES}`, filesText)
    if (git) parts.push("", `## § ${SEC_GIT}`, git)
    parts.push("", footer)
    return parts.join("\n")
  }

  // Recent turns use everything left after the fixed sections (newest first).
  let turnsText = ""
  const emptyDocLen = build("").length
  const turnCap = Math.max(0, budget - emptyDocLen)
  let includedTurns = 0
  let omittedTurns = 0
  if (turnCap > 80 && input.turns.length > 0) {
    const perTurnCap = Math.min(1800, Math.max(400, Math.floor(turnCap / 3)))
    const chosen: string[] = []
    let used = 0
    const noteReserve = 60
    for (let i = input.turns.length - 1; i >= 0; i--) {
      const t = input.turns[i]
      const label = t.role === "user" ? "Пользователь" : "Ассистент"
      const body = clipText(t.text.replace(/\r\n/g, "\n").trim(), perTurnCap, "middle")
      if (!body) continue
      const piece = `${label}: ${body}`
      const addLen = piece.length + (chosen.length ? 2 : 0)
      if (used + addLen > turnCap - noteReserve) {
        omittedTurns = i + 1
        break
      }
      chosen.unshift(piece)
      used += addLen
      includedTurns++
    }
    if (chosen.length) {
      turnsText =
        (omittedTurns > 0 ? `…(ещё ${omittedTurns} сообщений ранее опущено)…\n\n` : "") + chosen.join("\n\n")
    }
  }

  let doc = build(turnsText)
  if (doc.length > budget) {
    const excess = doc.length - budget
    if (state.length > excess + 200) {
      state = clipText(state, state.length - excess - 100, "middle")
      doc = build(turnsText)
    }
    if (doc.length > budget) doc = clipText(doc, budget, "middle")
  }

  const tokensEst = Math.ceil(doc.length / 3.2)
  return {
    doc,
    chars: doc.length,
    tokensEst,
    sections: { goal: !!goal, state: !!state, turns: includedTurns, files: fileList.length, git: !!git },
  }
}

function legacyTranscript(msgs: any[], maxChars: number): string {
  const parts: string[] = []
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue
    if (m.type === "user") {
      if (isNoiseUserMessage(m)) continue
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
      if (t) parts.push(`[СЖАТАЯ ИСТ��РИЯ]\n${t}`)
    }
  }
  let text = parts.join("\n\n")
  if (text.length > maxChars) text = "…(ранняя часть истории опущена)…\n\n" + text.slice(text.length - maxChars)
  return text
}

type ResetResult = {
  ok: boolean
  sessionID?: string
  account?: string
  handoffChars?: number
  handoffTokens?: number
  sameChat?: boolean
  mode?: "same" | "new"
  error?: string
}

type ResetOptions = {
  sessionID: string
  userText: string
  delivery?: string
  auto?: boolean
}

const SAME_CHAT_WAKE_TEXT = "Продолжай с того места, где мы остановились."
const SAME_CHAT_WAKE_DESC = "OpenCode Free: лимит сброшен — продолжаем в этом же чате"

// Send a synthetic (non-user-typed) message to wake a chat. The model reads it as user input; the
// transcript shows the short description instead of the text. Starts the agent unless resume=false.
async function wakeSession(ctx: any, sessionID: string, text: string, description: string): Promise<boolean> {
  try {
    const r = await serverJson("POST", `/api/session/${encodeURIComponent(sessionID)}/synthetic`, {
      text,
      description,
      delivery: "steer",
    })
    if (!r.ok) {
      log("wakeSession: synthetic failed", r.status)
      return false
    }
    return true
  } catch (e) {
    log("wakeSession failed", String(e))
    return false
  }
}

// Same-chat reset: rotate the account, give this chat a fresh gateway session affinity and let the
// agent continue in the same chat (no new chat, no handoff brief needed).
async function performSameChatReset(ctx: any, opts: ResetOptions): Promise<ResetResult> {
  const sessionID = opts.sessionID
  const userText = opts.userText
  const delivery = opts.delivery ?? "steer"
  if (!sessionID) return { ok: false, error: "no sessionID" }
  let info: any = null
  try {
    info = await ctx.session.get({ sessionID })
  } catch (e) {
    log("same-chat: get session failed", String(e))
  }
  if (!info) return { ok: false, error: "session not found" }

  const rotated = await rotateAccount(ctx)
  if (!rotated.label && !rotated.id) return { ok: false, error: "no accounts to rotate" }
  const account = rotated.label ?? ""
  if (rotated.switched) await sleep(2500) // let the model catalog settle after credential.activate

  const aff = await refreshSessionAffinity(ctx, sessionID, account)
  log(opts.auto ? "same-chat auto-reset" : "same-chat reset", {
    sessionID,
    rotated,
    affinity: aff?.affinity ?? "",
  })

  let woke = false
  try {
    if (userText) {
      await ctx.session.prompt({
        sessionID,
        text: userText,
        delivery,
        metadata: { "opencode-free-limit": { kind: "continue" } },
      })
      woke = true
    } else {
      woke = await wakeSession(ctx, sessionID, SAME_CHAT_WAKE_TEXT, SAME_CHAT_WAKE_DESC)
    }
  } catch (e) {
    log("same-chat: wake failed", String(e))
  }
  const out: ResetResult = { ok: true, sessionID, account, sameChat: true, mode: "same", handoffChars: 0, handoffTokens: 0 }
  if (!woke) out.error = "session was not woken"
  return out
}

async function performReset(ctx: any, opts: ResetOptions): Promise<ResetResult> {
  const settings = readSettings()
  // In single-chat mode (default) never open a new chat automatically: if same-chat continuation
  // fails, report the error and let the user decide (retry / add account).
  if (settings.singleChat !== false) return await performSameChatReset(ctx, opts)
  return await performNewChatReset(ctx, opts)
}

async function performNewChatReset(ctx: any, opts: ResetOptions): Promise<ResetResult> {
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

  // Build the brief before rotating: it only reads the source chat and never writes to it.
  const budgetRaw = Number(settings.handoffBudgetChars)
  const budget = Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : HANDOFF_BUDGET_DEFAULT
  let ctxItems: any[] | null = null
  try {
    ctxItems = await getContextItems(sessionID)
  } catch (e) {
    log("context fetch failed", String(e))
  }
  if (!ctxItems) {
    const msgs = await getMessages(sessionID)
    ctxItems = msgs
    log("context endpoint unavailable, falling back to messages", { count: msgs.length })
  }
  const prevDoc = await getHandoffEntry(sessionID)
  const extracted = extractContextState(ctxItems ?? [])
  const projectDir = String(info?.location?.directory ?? ctx?.location?.directory ?? "")
  let gitStatus = ""
  if (settings.includeGitStatus !== false) {
    try {
      gitStatus = gitStatusSummary(projectDir)
    } catch (e) {
      log("git status failed", String(e))
    }
  }
  const brief = buildHandoffDoc({
    title: String(info?.title ?? "Чат"),
    account: "",
    prevDoc,
    compaction: extracted.compaction,
    turns: extracted.turns,
    files: extracted.files,
    gitStatus,
    budget,
    projectDir,
  })
  // For an uncompacted long chat the brief is still useful: the latest user request is the
  // goal, the most recent turns fit the budget, files and git state tell where the work stands.
  // The full old history stays available in the old chat (OpenCode compaction handles it there).

  // Durable copy of the brief in the plugin folder, so the user can inspect what was handed over.
  try {
    writeFileSync(BRIEF_FILE, brief.doc + "\n", "utf8")
  } catch {}

  const rotated = await rotateAccount(ctx)
  // after credential.activate the provider/model catalog reloads asynchronously;
  // give it a moment, otherwise the first prompt can hit "Model unavailable"
  if (rotated.switched) await sleep(2500)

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
    handoffChars: brief.chars,
    handoffTokensEst: brief.tokensEst,
    sections: brief.sections,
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

  // The brief goes into the session's instructions as a <context> block: it survives restarts,
  // stays out of the chat transcript and is not duplicated in user messages.
  const put = await putHandoffEntry(newID, brief.doc)
  log("handoff entry stored", { newID, ok: put })

  let promptText: string
  if (put) {
    promptText = userText
      ? userText
      : "Продолжай с того места, где мы остановились. Конспект предыдущей работы — в блоке контекста."
  } else {
    // Fallback when instruction entries are not available on this server build.
    promptText = brief.doc + (userText ? `\n\n---\n\nСообщение пользователя:\n${userText}` : "")
  }

  try {
    await ctx.session.prompt({
      sessionID: newID,
      text: promptText,
      delivery,
      ...(put ? ({ metadata: { "opencode-free-limit": { kind: "continue" } } } as any) : {}),
    })
    log("prompted new session", { newID })
  } catch (e) {
    log("prompt new session failed", String(e))
    return { ok: true, sessionID: newID, account, handoffChars: brief.chars, sameChat: false, mode: "new", error: String(e) }
  }
  return {
    ok: true,
    sessionID: newID,
    account,
    handoffChars: brief.chars,
    handoffTokens: brief.tokensEst,
    sameChat: false,
    mode: "new",
  }
}

// ---- brief + context info for the pill / TUI / settings page -------------------------------------

type BriefInfo = { exists: boolean; source: string; chars: number; tokensEst: number; savedAt: number; text: string }

const tokensEstOf = (chars: number) => Math.ceil(Math.max(0, chars) / 3.2)

/** The brief of `sessionID` if it is a continuation chat, else the last saved brief file. */
async function readBrief(sessionID?: string): Promise<BriefInfo> {
  if (sessionID) {
    const entry = await getHandoffEntry(sessionID)
    if (entry && entry.trim()) {
      const chars = entry.length
      return { exists: true, source: "session", chars, tokensEst: tokensEstOf(chars), savedAt: 0, text: entry }
    }
  }
  try {
    if (existsSync(BRIEF_FILE)) {
      const raw = readFileSync(BRIEF_FILE, "utf8")
      const text = raw.replace(/\s+$/, "")
      if (text) {
        let savedAt = 0
        try {
          savedAt = Math.round(statSync(BRIEF_FILE).mtimeMs)
        } catch {}
        const chars = text.length
        return { exists: true, source: "file", chars, tokensEst: tokensEstOf(chars), savedAt, text }
      }
    }
  } catch (e) {
    log("readBrief failed", String(e))
  }
  return { exists: false, source: "none", chars: 0, tokensEst: 0, savedAt: 0, text: "" }
}

let modelsCache: { at: number; list: any[] } | null = null
async function modelContextLimit(providerID?: string, id?: string): Promise<number> {
  if (!providerID || !id) return 0
  const now = Date.now()
  if (!modelsCache || now - modelsCache.at > 60_000) {
    try {
      const parsed = await serverGet("/api/model")
      const data = Array.isArray(parsed) ? parsed : parsed?.data
      // the catalog can be briefly empty while it reloads after a credential switch: don't cache that
      if (Array.isArray(data) && data.length > 0) modelsCache = { at: now, list: data }
    } catch (e) {
      log("model list failed", String(e))
    }
  }
  const m = modelsCache?.list?.find((x: any) => x && x.providerID === providerID && x.id === id)
  return Math.max(0, Number(m?.limit?.context) || 0)
}

type ContextInfo = {
  tokens: number
  limit: number
  percent: number
  messages: number
  briefExists: boolean
  briefChars: number
  briefTokens: number
  briefSavedAt: number
  briefSource: string
}

async function contextInfo(sessionID?: string): Promise<ContextInfo> {
  const out: ContextInfo = {
    tokens: 0,
    limit: 0,
    percent: 0,
    messages: 0,
    briefExists: false,
    briefChars: 0,
    briefTokens: 0,
    briefSavedAt: 0,
    briefSource: "none",
  }
  if (sessionID) {
    const items = await getContextItems(sessionID)
    if (items) {
      out.messages = items.length
      let last: any = null
      for (let i = items.length - 1; i >= 0; i--) {
        const m = items[i]
        if (m && m.type === "assistant" && m.tokens && typeof m.tokens === "object") {
          last = m
          break
        }
      }
      if (last) {
        const t = last.tokens
        out.tokens =
          Math.max(0, Number(t.input) || 0) +
          Math.max(0, Number(t.output) || 0) +
          Math.max(0, Number(t.reasoning) || 0) +
          Math.max(0, Number(t.cache?.read) || 0) +
          Math.max(0, Number(t.cache?.write) || 0)
        out.limit = await modelContextLimit(last.model?.providerID, last.model?.id)
        out.percent = out.limit > 0 ? Math.min(999, Math.round((out.tokens / out.limit) * 100)) : 0
      }
    }
    const entry = await getHandoffEntry(sessionID)
    if (entry && entry.trim()) {
      out.briefExists = true
      out.briefSource = "session"
      out.briefChars = entry.length
      out.briefTokens = tokensEstOf(entry.length)
    }
  }
  if (!out.briefExists) {
    try {
      if (existsSync(BRIEF_FILE)) {
        const raw = readFileSync(BRIEF_FILE, "utf8")
        const text = raw.replace(/\s+$/, "")
        if (text) {
          out.briefExists = true
          out.briefSource = "file"
          out.briefChars = text.length
          out.briefTokens = tokensEstOf(text.length)
          try {
            out.briefSavedAt = Math.round(statSync(BRIEF_FILE).mtimeMs)
          } catch {}
        }
      }
    } catch {}
  }
  return out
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
                cooling: { type: "boolean" },
                cooldownUntil: { type: "number" },
                cooldownLeftMin: { type: "number" },
                fails: { type: "number" },
                cooldownSource: { type: "string" },
                hintUntil: { type: "number" },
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
          singleChat: { type: "boolean" },
          notifyOnReset: { type: "boolean" },
          cooldownMinutes: { type: "number" },
          cooldownMode: { type: "string" },
          notice: {
            type: "object",
            properties: {
              id: { type: "string" },
              kind: { type: "string" },
              sessionID: { type: "string" },
              at: { type: "number" },
              total: { type: "number" },
              ready: { type: "number" },
              cooling: { type: "number" },
              nearestLabel: { type: "string" },
              nearestUntil: { type: "number" },
              message: { type: "string" },
            },
            required: ["id", "kind", "sessionID", "at", "total", "ready", "cooling", "nearestLabel", "nearestUntil"],
          },
        },
        required: ["autoReset", "active", "accountCount"],
      },
    },
    ackNotice: {
      input: emptyInput,
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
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
          handoffChars: { type: "number" },
          handoffTokens: { type: "number" },
          sameChat: { type: "boolean" },
          mode: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok"],
      },
    },
    rotate: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          account: { type: "string" },
          switched: { type: "boolean" },
          affinity: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok", "account", "switched", "affinity"],
      },
    },
    removeAccount: {
      input: {
        type: "object",
        properties: { credentialID: { type: "string" } },
        required: ["credentialID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, error: { type: "string" } },
        required: ["ok"],
      },
    },
    brief: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        additionalProperties: false,
      },      output: {
        type: "object",
        properties: {
          exists: { type: "boolean" },
          source: { type: "string" },
          chars: { type: "number" },
          tokensEst: { type: "number" },
          savedAt: { type: "number" },
          text: { type: "string" },
        },
        required: ["exists", "source", "chars", "tokensEst", "savedAt", "text"],
      },
    },
    context: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          tokens: { type: "number" },
          limit: { type: "number" },
          percent: { type: "number" },
          messages: { type: "number" },
          briefExists: { type: "boolean" },
          briefChars: { type: "number" },
          briefTokens: { type: "number" },
          briefSavedAt: { type: "number" },
          briefSource: { type: "string" },
        },
        required: ["tokens", "limit", "percent", "messages", "briefExists", "briefChars", "briefTokens", "briefSavedAt", "briefSource"],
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
          duplicate: { type: "boolean" },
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
    getSettings: {
      input: emptyInput,
      output: {
        type: "object",
        properties: {
          handoffBudgetChars: { type: "number" },
          includeGitStatus: { type: "boolean" },
          maxAutoResetChain: { type: "number" },
          accountOrder: { type: "array", items: { type: "string" } },
          skipCredentials: { type: "array", items: { type: "string" } },
          singleChat: { type: "boolean" },
          notifyOnReset: { type: "boolean" },
          language: { type: "string" },
          cooldownMinutes: { type: "number" },
          cooldownMode: { type: "string" },
        },
        required: ["handoffBudgetChars", "includeGitStatus", "maxAutoResetChain", "accountOrder", "skipCredentials", "singleChat", "cooldownMinutes"],
      },
    },
    usage: {
      input: emptyInput,
      output: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
    setSettings: {
      input: {
        type: "object",
        properties: {
          handoffBudgetChars: { type: "number" },
          includeGitStatus: { type: "boolean" },
          maxAutoResetChain: { type: "number" },
          singleChat: { type: "boolean" },
          notifyOnReset: { type: "boolean" },
          language: { type: "string" },
          cooldownMinutes: { type: "number" },
          cooldownMode: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          handoffBudgetChars: { type: "number" },
          includeGitStatus: { type: "boolean" },
          maxAutoResetChain: { type: "number" },
          accountOrder: { type: "array", items: { type: "string" } },
          skipCredentials: { type: "array", items: { type: "string" } },
          singleChat: { type: "boolean" },
          notifyOnReset: { type: "boolean" },
          language: { type: "string" },
          cooldownMinutes: { type: "number" },
          cooldownMode: { type: "string" },
        },
        required: ["handoffBudgetChars", "includeGitStatus", "maxAutoResetChain", "accountOrder", "skipCredentials", "singleChat", "cooldownMinutes"],
      },
    },
  },
  events: {
    notice: {
      schema: {
        type: "object",
        properties: {
          id: { type: "string" },
          kind: { type: "string" },
          sessionID: { type: "string" },
          at: { type: "number" },
          total: { type: "number" },
          ready: { type: "number" },
          cooling: { type: "number" },
          nearestLabel: { type: "string" },
          nearestUntil: { type: "number" },
          message: { type: "string" },
        },
        required: ["id", "kind", "sessionID", "at", "total", "ready", "cooling", "nearestLabel", "nearestUntil"],
        additionalProperties: false,
      },
    },
  },
})

export default Plugin.define({
  id: "opencode-free-limit",
  async setup(ctx) {
    log("plugin loaded", ctx?.location?.directory ?? "")
    ensureLocalNoProxy()

    const resetting = new Set<string>()
    const autoHandled = new Set<string>()
    const autoInFlight = new Set<string>()
    const sessionChain = new Map<string, number>()
    // consecutive same-chat free-limit retries per session { count, lastAt }
    const sameChatAttempts = new Map<string, { count: number; lastAt: number }>()
    const disposers: Array<() => any> = []
    let disableTimer: any = null
    let lastCooldownCheck = 0
    // add-account snapshots for duplicate detection (attemptID -> credential ids before login)
    const addAttempts = new Map<string, { ids: Set<string>; prevActiveID: string }>()
    let rpcEvents: any = null
    let lastNotice: Notice | null = null
    // Throttles: repeated 429s from parallel chats must not flood the log or re-publish the same notice.
    const lastLimitLog = new Map<string, number>()
    const lastAllCoolingNotice = new Map<string, number>()

    const buildNotice = (
      kind: NoticeKind,
      sessionID: string,
      accounts: AccountInfo[],
      extra: Partial<Notice> = {},
    ): Notice => {
      const now = Date.now()
      const coolingAccounts = accounts.filter((a) => a.cooling)
      const nearest = coolingAccounts
        .slice()
        .sort((a, b) => (a.cooldownUntil || Number.MAX_SAFE_INTEGER) - (b.cooldownUntil || Number.MAX_SAFE_INTEGER))[0]
      return {
        id: `n_${now}_${Math.random().toString(36).slice(2, 8)}`,
        kind,
        sessionID,
        at: now,
        total: accounts.length,
        ready: Math.max(0, accounts.length - coolingAccounts.length),
        cooling: coolingAccounts.length,
        nearestLabel: nearest?.label ?? "",
        nearestUntil: nearest?.cooldownUntil ?? 0,
        ...extra,
      }
    }
    const publishNotice = async (notice: Notice) => {
      lastNotice = notice
      log("notice published", {
        id: notice.id,
        kind: notice.kind,
        sessionID: notice.sessionID,
        total: notice.total,
        ready: notice.ready,
        cooling: notice.cooling,
        nearestLabel: notice.nearestLabel,
        nearestUntil: notice.nearestUntil,
      })
      try {
        await rpcEvents?.emit?.("notice", notice)
      } catch (e) {
        log("notice emit failed", String(e))
      }
    }
    const allCoolingNotice = async (sessionID: string): Promise<Notice | null> => {
      const info = await accountsInfo()
      if (info.accounts.length > 0 && info.accounts.some((a) => !a.cooling)) return null
      const notice = buildNotice("all-cooling", sessionID, info.accounts)
      await publishNotice(notice)
      return notice
    }

    // ---- RPC for the GUI/TUI halves ----
    try {
      const rpcReg = await ctx.rpc.register(FreeLimitRpc, {
        accounts: async () => await accountsInfo(),
        status: async () => {
          const info = await accountsInfo()
          const s = effectiveSettings(readSettings())
          return {
            autoReset: readAutoReset(),
            active: info.active,
            accountCount: info.accounts.length,
            singleChat: s.singleChat,
            notifyOnReset: s.notifyOnReset,
            cooldownMinutes: s.cooldownMinutes,
            cooldownMode: s.cooldownMode,
            ...(lastNotice ? { notice: lastNotice } : {}),
          }
        },
        ackNotice: async () => {
          lastNotice = null
          return { ok: true }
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
            if (readSettings().singleChat !== false) {
              const blocked = await allCoolingNotice(sid)
              if (blocked) return { ok: false, error: "all-cooling" }
            }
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
        rotate: async (input: any) => {
          const sid = String(input?.sessionID ?? "")
          const settings = readSettings()
          const rotated = await rotateAccount(ctx)
          if (!rotated.label && !rotated.id) {
            return { ok: false, account: "", switched: false, affinity: false, error: "no accounts to switch to" }
          }
          let affinity = false
          if (sid && settings.singleChat !== false) {
            const aff = await refreshSessionAffinity(ctx, sid, rotated.label ?? "")
            affinity = !!aff
          }
          log("rotate rpc", { sessionID: sid, rotated, affinity })
          return { ok: true, account: rotated.label ?? "", switched: rotated.switched, affinity }
        },
        removeAccount: async (input: any) => {
          const id = String(input?.credentialID ?? "")
          if (!id) return { ok: false, error: "credentialID required" }
          try {
            const creds = await listCreds()
            const target = creds.find((c) => c.id === id)
            if (!target) return { ok: false, error: "account not found" }
            if (target.integrationID !== "opencode" || target.value?.type !== "oauth") {
              return { ok: false, error: "not an OpenCode OAuth account" }
            }
            const label = accountLabel(target)
            const key = accountKey(target)
            const open = creds.filter((c) => c.integrationID === "opencode")
            // Delete every duplicate login of the same account, not only the row shown in Settings.
            const doomed = open.filter(
              (c) => c.value?.type === "oauth" && (accountKey(c) === key || accountLabel(c) === label),
            )
            const active = open.find((c) => c.active)
            if (active && doomed.some((c) => c.id === active.id)) {
              const next = accountList(
                open.filter((c) => !doomed.some((d) => d.id === c.id)),
                readSettings(),
              ).find((c) => !cooldownInfo(accountLabel(c)).cooling)
              const fallback = accountList(open.filter((c) => !doomed.some((d) => d.id === c.id)), readSettings())[0]
              const activate = next ?? fallback
              if (activate) {
                await ctx.credential.activate({ credentialID: activate.id })
                log("removeAccount: activated another account before delete", accountLabel(activate), activate.id)
              }
            }
            let deleted = 0
            for (const c of doomed) {
              const r = await serverJson("DELETE", `/api/credential/${encodeURIComponent(c.id)}`)
              if (r.ok) deleted++
              else log("removeAccount: delete failed", c.id, r.status)
            }
            if (deleted === 0) return { ok: false, error: "delete failed" }
            clearAccountCooldown(label)
            const st = readState()
            if (st.affinity) {
              const affinity = { ...st.affinity }
              let dirty = false
              for (const [k, v] of Object.entries(affinity)) {
                if (v && v.account === label) {
                  delete affinity[k]
                  dirty = true
                }
              }
              if (dirty) writeState({ ...st, affinity })
            }
            // Drop deleted credentials from skipCredentials so settings.json does not keep dead ids.
            const settings = readSettings()
            if (Array.isArray(settings.skipCredentials) && settings.skipCredentials.length > 0) {
              const ids = new Set(doomed.map((c) => c.id))
              const nextSkip = settings.skipCredentials.filter((x) => !ids.has(x))
              if (nextSkip.length !== settings.skipCredentials.length) writeSettingsPatch({ skipCredentials: nextSkip })
            }
            log("account removed", { label, credentialIDs: doomed.map((c) => c.id), deleted })
            return { ok: true }
          } catch (e) {
            log("removeAccount failed", String(e))
            return { ok: false, error: String(e) }
          }
        },
        brief: async (input: any) => await readBrief(String(input?.sessionID ?? "") || undefined),
        context: async (input: any) => await contextInfo(String(input?.sessionID ?? "") || undefined),
        addAccount: async () => {
          const before = (await listCreds()).filter((c) => c.integrationID === "opencode")
          const prevActive = before.find((c) => c.active)
          const attempt: any = await ctx.integration.oauth.connect({ integrationID: "opencode", methodID: "device" })
          const d = attempt?.data ?? attempt ?? {}
          const attemptID = String(d.attemptID ?? "")
          if (attemptID) {
            addAttempts.set(attemptID, {
              ids: new Set(before.map((c) => c.id)),
              prevActiveID: prevActive?.id ?? "",
            })
          }
          log("add-account started", attemptID)
          return {
            attemptID,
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
              const creds = (await listCreds()).filter((c) => c.integrationID === "opencode")
              const meta = addAttempts.get(attemptID)
              addAttempts.delete(attemptID)
              // The credential created by this login attempt is the one whose id was not present before.
              const newCred = meta ? creds.find((c) => !meta.ids.has(c.id)) ?? null : null
              const others = meta ? creds.filter((c) => meta.ids.has(c.id)) : creds
              const sameAccount = (a: Cred, b: Cred) =>
                accountKey(a) === accountKey(b) ||
                accountLabel(a).trim().toLowerCase() === accountLabel(b).trim().toLowerCase()
              const duplicate = !!(newCred && others.some((c) => sameAccount(c, newCred)))
              if (newCred && duplicate) {
                // This account is already in the list: restore the previous active account and drop
                // the freshly created duplicate credential so the account list does not grow.
                if (meta?.prevActiveID) {
                  try {
                    await ctx.credential.activate({ credentialID: meta.prevActiveID })
                  } catch (e) {
                    log("add-account duplicate: restore active failed", String(e))
                  }
                }
                const deleted = await serverJson("DELETE", `/api/credential/${encodeURIComponent(newCred.id)}`)
                log("add-account duplicate detected", {
                  label: accountLabel(newCred),
                  id: newCred.id,
                  deleted: deleted.ok,
                  deleteStatus: deleted.status,
                  restoredActive: meta?.prevActiveID ?? "",
                })
                return {
                  status: "complete",
                  label: accountLabel(newCred),
                  credentialID: newCred.id,
                  duplicate: true,
                }
              }
              const active = creds.find((c) => c.active)
              log("add-account complete", active?.label)
              return {
                status: "complete",
                label: active?.label ?? "",
                credentialID: active?.id ?? "",
                duplicate: false,
              }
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
        getSettings: async () => effectiveSettings(readSettings()),
        usage: async () => {
          const report = await collectUsage({ cooldowns: readState().cooldowns })
          if (!report) {
            return { text: "Не удалось прочитать базу OpenCode (opencode.db). Проверьте, что OpenCode Desktop запущен." }
          }
          return { text: formatUsage(report) }
        },
        setSettings: async (input: any) => {
          const patch: Partial<PluginSettings> = {}
          if (typeof input?.handoffBudgetChars === "number" && Number.isFinite(input.handoffBudgetChars)) {
            const v = Math.min(HANDOFF_BUDGET_MAX, Math.max(HANDOFF_BUDGET_MIN, Math.round(input.handoffBudgetChars)))
            patch.handoffBudgetChars = v
          }
          if (typeof input?.includeGitStatus === "boolean") patch.includeGitStatus = input.includeGitStatus
          if (typeof input?.maxAutoResetChain === "number" && Number.isFinite(input.maxAutoResetChain)) {
            patch.maxAutoResetChain = Math.max(0, Math.min(50, Math.round(input.maxAutoResetChain)))
          }
          if (typeof input?.singleChat === "boolean") patch.singleChat = input.singleChat
          if (typeof input?.notifyOnReset === "boolean") patch.notifyOnReset = input.notifyOnReset
          if (typeof input?.language === "string") patch.language = normalizeLanguage(input.language)
          if (typeof input?.cooldownMinutes === "number" && Number.isFinite(input.cooldownMinutes)) {
            patch.cooldownMinutes = Math.max(0, Math.min(COOLDOWN_MAX_MINUTES, Math.round(input.cooldownMinutes)))
          }
          if (typeof input?.cooldownMode === "string") {
            const m = input.cooldownMode.toLowerCase()
            if (m === "smart" || m === "learned" || m === "estimate" || m === "off") patch.cooldownMode = m
          }
          if (Object.keys(patch).length > 0) writeSettingsPatch(patch)
          log("settings updated", patch)
          return effectiveSettings(readSettings())
        },
      })
      rpcEvents = (rpcReg as any)?.events ?? null
      if (rpcReg && typeof (rpcReg as any).dispose === "function") disposers.push(() => (rpcReg as any).dispose())
      log("rpc registered")
    } catch (e) {
      log("rpc register failed", String(e))
    }

    // ---- session affinity override (single-chat mode) ----
    // The gateway free limit is tied to the affinity headers derived from the session ID. A fresh
    // native-format ID in all four headers makes the gateway treat the same chat as a new session.
    // Applied to every request of a chat that has an override; children/forks inherit the original
    // affinity value in their headers and match the same override key.
    try {
      const affinityReg = await ctx.session.hook(
        "model.request",
        (event: any) => {
          try {
            const headers = event?.headers
            if (!headers || typeof headers !== "object") return
            const orig = String(
              headers["x-session-affinity"] ?? headers["X-Session-Id"] ?? headers["x-opencode-session"] ?? "",
            )
            const sid = String(event?.sessionID ?? "")
            if (!orig && !sid) return
            const st = readState()
            const map = st.affinity && typeof st.affinity === "object" ? st.affinity : null
            if (!map) return
            const entry = (orig && map[orig]) || (sid && map[sid]) || null
            if (!entry || !entry.affinity) return
            const fresh = entry.affinity
            headers["x-opencode-session"] = fresh
            headers["x-session-affinity"] = fresh
            headers["X-Session-Id"] = fresh
            headers["x-opencode-session-id"] = fresh
          } catch (e) {
            log("model.request hook error", String(e))
          }
        },
        { providerID: "opencode" },
      )
      if (affinityReg && typeof (affinityReg as any).dispose === "function")
        disposers.push(() => (affinityReg as any).dispose())
      log("model.request hook registered")
    } catch (e) {
      log("model.request hook register failed", String(e))
    }

    // ---- success observer: reset the same-chat retry counter, clear account cooldown ----
    try {
      const httpReg = await ctx.session.hook(
        "http.response",
        (event: any) => {
          try {
            const status = Number(event?.response?.status ?? 0)
            if (!(status >= 200 && status < 400)) return
            const sid = String(event?.sessionID ?? "")
            if (sid) sameChatAttempts.delete(sid)
            if (sid) lastAllCoolingNotice.delete(sid)
            lastNotice = null
            if (Date.now() - lastCooldownCheck > 5000) {
              lastCooldownCheck = Date.now()
              void (async () => {
                try {
                  const st = readState()
                  if (!st.cooldowns || Object.keys(st.cooldowns).length === 0) return
                  const act = await activeAccount()
                  const entry = act?.label ? readState().cooldowns?.[act.label] : undefined
                  if (act?.label && entry) {
                    // The account answered again. A daily-UTC cooldown is authoritative: do not
                    // learn an 18 h window from a 20 h gap, or the next limit will open too early.
                    if (entry.source === "daily-utc") {
                      clearAccountCooldown(act.label)
                      log("cooldown cleared on success (daily-utc; no learned window)", act.label)
                      return
                    }
                    // The time since its limit is a real recovery sample.
                    // Turn it into the learned recovery window, then clear the cooldown.
                    const nowMs = Date.now()
                    // the retry burst after a limit may succeed within seconds (same-chat rotation of the
                    // just-limited account is impossible, so only count gaps >= 30 min as recoveries)
                    const gap = entry.limitedAt && nowMs - entry.limitedAt >= 30 * 60_000 ? nowMs - entry.limitedAt : 0
                    if (gap > 0) {
                      const learned = learnRecovery(act.label, entry.limitedAt, nowMs)
                      if (learned) {
                        log("recovery learned", {
                          account: act.label,
                          gapHours: Math.round((gap / 3600_000) * 10) / 10,
                          windowHours: Math.round((learned.windowMs / 3600_000) * 10) / 10,
                        })
                      }
                    }
                    clearAccountCooldown(act.label)
                    log("cooldown cleared on success", act.label)
                  }
                } catch {}
              })()
            }
          } catch (e) {
            log("http.response hook error", String(e))
          }
        },
        { providerID: "opencode" },
      )
      if (httpReg && typeof (httpReg as any).dispose === "function") disposers.push(() => (httpReg as any).dispose())
    } catch (e) {
      log("http.response hook register failed", String(e))
    }

    // ---- auto-reset hook ----
    // New-chat handoff fallback (the v2.2 behavior; also the only path when singleChat is off).
    const scheduleNewChatReset = (event: any, type: string) => {
      const sessionID = String(event.sessionID)
      if (autoHandled.has(sessionID) || autoInFlight.has(sessionID)) return
      autoInFlight.add(sessionID)
      const chain = sessionChain.get(sessionID) ?? 0
      setTimeout(async () => {
        try {
          const settings = readSettings()
          const info = await accountsInfo()
          const limit = Math.max(1, Number(settings.maxAutoResetChain) || info.accounts.length)
          if (chain >= limit) {
            log("auto-reset chain limit reached", { sessionID, chain })
            return
          }
          log("auto-reset triggered", { sessionID, type, chain })
          if (resetting.has(sessionID)) return
          resetting.add(sessionID)
          try {
            const res = await performNewChatReset(ctx, {
              sessionID,
              userText: "",
              delivery: "steer",
              auto: true,
            })
            if (res.ok && res.sessionID) {
              autoHandled.add(sessionID)
              sessionChain.set(res.sessionID, chain + 1)
              log("auto-reset done", {
                from: sessionID,
                to: res.sessionID,
                account: res.account,
                handoffChars: res.handoffChars,
              })
            }
          } finally {
            resetting.delete(sessionID)
          }
        } catch (e) {
          log("auto-reset failed", String(e))
        } finally {
          autoInFlight.delete(sessionID)
        }
      }, 600)
    }

    try {
      const retryReg = await ctx.session.hook(
        "retry",
        async (event: any) => {
          try {
            const err = event?.error ?? {}
            const type = String(err.type ?? err._tag ?? "")
            const msg = String(err.message ?? err.body ?? err.cause?.message ?? "")
            const freeLimit =
              type === "provider.free-limit" ||
              type.includes("free-limit") ||
              /FreeUsageLimitError|Free usage limit/i.test(msg)
            if (!freeLimit) return
            if (!event.sessionID || !event.agent) return
            const sid = String(event.sessionID)
            const settings = readSettings()
            const attempt = Math.max(2, Number(event.attempt) || 2)

            // Cooldown tracker: record the account that is failing right now. Done even when
            // auto-reset is off so manual rotation/status still know which accounts are cooling.
            // A reset time is taken from the error itself when the gateway names one (resetsAt field
            // or "resets at …" text); retryAfterMs is jittered on purpose and never used.
            const act = await activeAccount()
            if (act?.label) {
              const nowMs = Date.now()
              const prevCooldown = readState().cooldowns?.[act.label]
              const wasCooling = !!prevCooldown && (Number(prevCooldown.until) || 0) > nowMs
              // time since this account's previous limit, if it was previously limited
              const gapHours =
                prevCooldown?.limitedAt && nowMs > prevCooldown.limitedAt
                  ? Math.round(((nowMs - prevCooldown.limitedAt) / 3600_000) * 10) / 10
                  : undefined
              const hint = parseResetHint(err as ErrorLike, nowMs)
              const entry = markAccountLimited(
                act.label,
                settings,
                { error: err as ErrorLike, hint, gapHours },
                nowMs,
              )
              const lastLog = lastLimitLog.get(act.label) ?? 0
              if (!wasCooling || nowMs - lastLog >= 5 * 60_000) {
                lastLimitLog.set(act.label, nowMs)
                log("free-limit observed", {
                  sessionID: sid,
                  account: act.label,
                  attempt,
                  type,
                  cooldownSource: entry?.source ?? "",
                  until: entry?.until ? new Date(entry.until).toISOString() : "",
                  hint: hint ? describeHint(hint) : "",
                  gapHours: gapHours ?? null,
                  fails: entry?.fails ?? 0,
                })
              } else {
                log("free-limit repeated on a cooling account", {
                  sessionID: sid,
                  account: act.label,
                  fails: entry?.fails ?? 0,
                  until: entry?.until ? new Date(entry.until).toISOString() : "",
                })
              }
            }

            if (!readAutoReset()) return

            // v2.2 behavior: hand over to a continuation chat with a brief.
            if (settings.singleChat === false) {
              event.decision = { retry: false }
              scheduleNewChatReset(event, type)
              return
            }

            // Single-chat auto-reset: rotate + fresh session affinity, then let OpenCode retry the
            // same request (same chat, same assistant message) after the catalog settles.
            // Single-chat mode never opens a new chat automatically: if no account is ready or
            // retries are exhausted, publish a notice for the GUI dialog (add account / retry).
            const info = await accountsInfo()
            const accounts = info.accounts
            const ready = accounts.filter((a) => !a.cooling).length
            if (accounts.length === 0 || ready === 0) {
              sameChatAttempts.delete(sid)
              event.decision = { retry: false }
              const nowNotice = Date.now()
              const lastAllCooling = lastAllCoolingNotice.get(sid) ?? 0
              if (nowNotice - lastAllCooling >= 2 * 60_000) {
                lastAllCoolingNotice.set(sid, nowNotice)
                const notice = buildNotice("all-cooling", sid, accounts)
                await publishNotice(notice)
                log("all accounts cooling, single-chat continuation paused", {
                  sessionID: sid,
                  total: notice.total,
                  cooling: notice.cooling,
                  nearest: notice.nearestLabel,
                  nearestUntil: notice.nearestUntil,
                })
              }
              return
            }
            const accountCount = Math.max(1, accounts.length)
            const configured = Number(settings.maxAutoResetChain) || accountCount
            const chainLimit = Math.max(1, Math.min(SAME_CHAT_MAX_RETRIES, configured, accountCount))
            const rec = sameChatAttempts.get(sid)
            const now = Date.now()
            const used = !rec || now - rec.lastAt > 10 * 60_000 ? 1 : rec.count + 1
            if (used > chainLimit || attempt > 10) {
              sameChatAttempts.delete(sid)
              event.decision = { retry: false }
              const notice = buildNotice("retry-limit", sid, accounts)
              await publishNotice(notice)
              log("same-chat retry limit reached, showing notice (no new chat)", {
                sessionID: sid,
                used,
                attempt,
                chainLimit,
                ready,
              })
              return
            }
            sameChatAttempts.set(sid, { count: used, lastAt: now })
            try {
              const rotated = await rotateAccount(ctx)
              if (!rotated.label && !rotated.id) throw new Error("no accounts to switch to")
              const aff = await refreshSessionAffinity(ctx, sid, rotated.label ?? "")
              if (!aff) throw new Error("session not found for affinity refresh")
              event.decision = { retry: true, delay: rotated.switched ? 3000 : 800 }
              log("same-chat retry scheduled", {
                sessionID: sid,
                attempt,
                used,
                chainLimit,
                rotated,
                affinity: aff.affinity,
              })
            } catch (e) {
              event.decision = { retry: false }
              sameChatAttempts.delete(sid)
              const after = await accountsInfo().catch(() => ({ active: "", accounts: [] as AccountInfo[] }))
              const notice = buildNotice("retry-failed", sid, after.accounts, { message: String(e) })
              await publishNotice(notice)
              log("same-chat retry failed, showing notice (no new chat)", String(e))
            }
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
            "Сбросить лимит бесплатной модели: сменить аккаунт и продолжить в этом же чате (или в новом чате с конспектом)",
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
              if (readSettings().singleChat !== false) {
                const blocked = await allCoolingNotice(String(sessionID))
                if (blocked) return
              }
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
