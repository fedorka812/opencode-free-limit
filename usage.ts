// Per-account usage report for OpenCode Free.
//
// Reads the local OpenCode SQLite database (read-only) and aggregates assistant messages by the
// credential that served them. No network, no writes: safe to run while OpenCode is working.
// Used by the `usage` RPC and the `/usage` command; also runnable as `node scripts/usage-report.ts`.

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type UsageAccount = {
  label: string
  messages: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  totalTokens: number
  cost: number
  limits: number
  first: number
  last: number
  lastLimit: number
  lastSuccess: number
  dayMessages: number
  dayTokens: number
  windowMessages: number
  windowTokens: number
  credentials: string[]
  cooldownUntil?: number
}

export type UsageTotals = Omit<UsageAccount, "label" | "first" | "last" | "lastLimit" | "lastSuccess" | "cooldownUntil" | "credentials">

export type UsageReport = {
  generatedAt: number
  dbPath: string
  accounts: UsageAccount[]
  totals: UsageTotals
}

type UsageOptions = {
  dbPath?: string
  now?: number
  /** Cooldowns from state.json, keyed by account label; only used for display. */
  cooldowns?: Record<string, { until?: number }>
}

const DAY = 24 * 3600_000
const FIVE_HOURS = 5 * 3600_000

export function defaultDbPath(): string {
  return join(homedir(), ".local", "share", "opencode", "opencode.db")
}

async function openDb(path: string): Promise<any | null> {
  // Node 22+ / Bun both expose a synchronous SQLite API; try Node first, then Bun.
  try {
    const mod: any = await import("node:sqlite")
    if (mod?.DatabaseSync) return new mod.DatabaseSync(path, { readOnly: true })
  } catch {}
  try {
    const mod: any = await import("bun:sqlite")
    if (mod?.Database) return new mod.Database(path, { readonly: true })
  } catch {}
  return null
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function emptyTotals(): UsageTotals {
  return {
    messages: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    totalTokens: 0,
    cost: 0,
    limits: 0,
    dayMessages: 0,
    dayTokens: 0,
    windowMessages: 0,
    windowTokens: 0,
  }
}

function emptyAccount(label: string): UsageAccount {
  return {
    label,
    messages: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    totalTokens: 0,
    cost: 0,
    limits: 0,
    first: 0,
    last: 0,
    lastLimit: 0,
    lastSuccess: 0,
    dayMessages: 0,
    dayTokens: 0,
    windowMessages: 0,
    windowTokens: 0,
    credentials: [],
  }
}

/** Aggregate the local OpenCode DB by account. Returns null when the DB/SQLite is unavailable. */
export async function collectUsage(opts: UsageOptions = {}): Promise<UsageReport | null> {
  const dbPath = opts.dbPath ?? defaultDbPath()
  if (!existsSync(dbPath)) return null
  const db = await openDb(dbPath)
  if (!db) return null
  try {
    const creds = new Map<string, string>()
    for (const row of db.prepare("select id, label, value from credential where integration_id = 'opencode'").all() as any[]) {
      try {
        const value = JSON.parse(String(row.value ?? "{}"))
        if (value?.type === "oauth" && value?.access) creds.set(String(row.id), String(row.label ?? row.id))
      } catch {}
    }
    if (creds.size === 0) return null

    const now = opts.now ?? Date.now()
    const accounts = new Map<string, UsageAccount>()
    for (const label of new Set(creds.values())) accounts.set(label, emptyAccount(label))
    const rows = db
      .prepare(
        `select
           json_extract(data, '$.credentialID') as cid,
           coalesce(json_extract(data, '$.tokens.input'), 0) as input,
           coalesce(json_extract(data, '$.tokens.output'), 0) as output,
           coalesce(json_extract(data, '$.tokens.reasoning'), 0) as reasoning,
           coalesce(json_extract(data, '$.tokens.cache.read'), 0) as cache_read,
           coalesce(json_extract(data, '$.cost'), 0) as cost,
           json_extract(data, '$.error.type') as error_type,
           time_created as ts
         from session_message
         where type = 'assistant'`,
      )
      .all() as any[]

    for (const row of rows) {
      const cid = row.cid === null || row.cid === undefined ? "" : String(row.cid)
      const label = creds.get(cid)
      if (!label) continue
      let account = accounts.get(label)
      if (!account) {
        account = emptyAccount(label)
        accounts.set(label, account)
      }
      const ts = num(row.ts)
      const input = num(row.input)
      const output = num(row.output)
      const reasoning = num(row.reasoning)
      const cacheRead = num(row.cache_read)
      const total = input + output + reasoning
      const errorType = String(row.error_type ?? "")
      const isLimit = errorType.includes("free-limit")
      account.cost += num(row.cost)
      if (total > 0 || cacheRead > 0) {
        account.messages += 1
        account.input += input
        account.output += output
        account.reasoning += reasoning
        account.cacheRead += cacheRead
        account.totalTokens += total
        if (!account.first || ts < account.first) account.first = ts
        if (ts > account.last) account.last = ts
        if (ts > account.lastSuccess) account.lastSuccess = ts
        if (now - ts <= DAY) {
          account.dayMessages += 1
          account.dayTokens += total
        }
        if (now - ts <= FIVE_HOURS) {
          account.windowMessages += 1
          account.windowTokens += total
        }
      }
      if (isLimit) {
        account.limits += 1
        if (ts > account.lastLimit) account.lastLimit = ts
      }
      if (!account.credentials.includes(cid)) account.credentials.push(cid)
    }

    if (accounts.size === 0) return null
    const cooldowns = opts.cooldowns ?? {}
    const list = [...accounts.values()].map((a) => ({
      ...a,
      cooldownUntil: Math.max(0, Number(cooldowns[a.label]?.until) || 0),
    }))
    list.sort((a, b) => b.totalTokens - a.totalTokens || b.messages - a.messages)
    const totals = emptyTotals()
    for (const a of list) {
      totals.messages += a.messages
      totals.input += a.input
      totals.output += a.output
      totals.reasoning += a.reasoning
      totals.cacheRead += a.cacheRead
      totals.totalTokens += a.totalTokens
      totals.cost += a.cost
      totals.limits += a.limits
      totals.dayMessages += a.dayMessages
      totals.dayTokens += a.dayTokens
      totals.windowMessages += a.windowMessages
      totals.windowTokens += a.windowTokens
    }
    return { generatedAt: now, dbPath, accounts: list, totals }
  } finally {
    try {
      db.close()
    } catch {}
  }
}

function fmtInt(n: number): string {
  return new Intl.NumberFormat("ru-RU").format(Math.round(n))
}

function fmtTime(ts: number): string {
  if (!ts) return "-"
  return new Date(ts).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length)
}

/** Human-readable report used by the `/usage` command and the settings page. */
export function formatUsage(report: UsageReport): string {
  const lines: string[] = []
  const when = new Date(report.generatedAt).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
  lines.push(`OpenCode Free — расход по аккаунтам (${when})`)
  lines.push("")
  lines.push(
    pad("Аккаунт", 27) +
      pad("Сообщ.", 7) +
      pad("Токены", 13) +
      pad("Из них out", 12) +
      pad("Кэш", 13) +
      pad("Лимиты", 7) +
      "Последняя активность",
  )
  for (const a of report.accounts) {
    const cooling = a.cooldownUntil > report.generatedAt ? ` (остывает до ${fmtTime(a.cooldownUntil)})` : ""
    lines.push(
      pad(a.label, 27) +
        pad(fmtInt(a.messages), 7) +
        pad(fmtInt(a.totalTokens), 13) +
        pad(fmtInt(a.output + a.reasoning), 12) +
        pad(fmtInt(a.cacheRead), 13) +
        pad(fmtInt(a.limits), 7) +
        (a.last ? fmtTime(a.last) : "-") +
        cooling,
    )
  }
  const t = report.totals
  lines.push("")
  lines.push(
    pad("ИТОГО", 27) +
      pad(fmtInt(t.messages), 7) +
      pad(fmtInt(t.totalTokens), 13) +
      pad(fmtInt(t.output + t.reasoning), 12) +
      pad(fmtInt(t.cacheRead), 13) +
      pad(fmtInt(t.limits), 7),
  )
  lines.push("")
  lines.push(
    `За 24 ч: ${fmtInt(t.dayMessages)} сообщ., ${fmtInt(t.dayTokens)} токенов. ` +
      `За 5 ч: ${fmtInt(t.windowMessages)} сообщ., ${fmtInt(t.windowTokens)} токенов.`,
  )
  lines.push("Токены = input + output + reasoning (без чтения кэша); кэш показан отдельно.")
  lines.push("Лимиты = полученные ответы 429 (включая повторные попытки).")
  return lines.join("\n")
}
