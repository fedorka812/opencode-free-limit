// OpenCode Free Unlimited — reset-time hints and cooldown helpers (pure; tested by scripts/test-cooldown.ts).
//
// Can the reset time be predicted from the error? Partly:
//  - OpenCode's Desktop source (session/composer/free_limit.rs) says OpenCode Console JITTERS the
//    free-tier refusal's `retry-after` on purpose, so `retryAfterMs` is NOT a reset time.
//  - OpenCode's TUI (packages/tui/src/util/usage-limits.ts) reads `resetsAt` from the error response
//    body ("OpenCode Console names it `resetsAt` in every protocol's error envelope"), and older
//    messages spell the time out in text: "You've used today's free messages. They reset at 21:00."
//    / "They reset at 5:30 AM · 10/29/2026." / "It resets at Oct 28, 2026, 8:00 PM."
//  - The plain `FreeUsageLimitError` this plugin usually receives has neither: retryAfterMs ~60-75 min
//    (jittered) and a message without a time. For those the caller falls back to the learned recovery
//    window of that account or to the configured `cooldownMinutes` estimate.
//
// Accepted hint sources: `resetsAt` / `resets_at` / `resetAt` / `reset_at` fields anywhere in the error
// JSON / metadata (ISO string, epoch ms or seconds), and reset times written in the message text.

export type ResetHintSource = "resetsAt" | "message"
/** `dailyMin`: minutes since local midnight when the message named only a clock time ("reset at 21:00"),
 *  i.e. the account's daily reset time-of-day that can be reused for later limits. */
export type ResetHint = { until: number; source: ResetHintSource; text?: string; dailyMin?: number }

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// ---- cooldown decision (pure; the server half calls this) ----------------------------------------

export type CooldownMode = "smart" | "learned" | "estimate" | "off"
export type CooldownSource = "hint-resetsAt" | "hint-message" | "daily" | "daily-utc" | "learned" | "estimate"

export type CooldownEntry = {
  limitedAt: number
  until: number
  fails: number
  /** Failed probes after a previous window expired (drives the 8 h -> 16 h -> 24 h backoff).
   *  Unlike `fails`, parallel 429s inside one active window do not inflate it. */
  probeFails?: number
  source?: CooldownSource
  hintUntil?: number
  hintSource?: "resetsAt" | "message"
  hintText?: string
  dailyMin?: number
  gapHours?: number
  recoveryMs?: number
  learnedAt?: number
}

export type CooldownInputs = {
  mode: CooldownMode
  /** Configured fallback estimate, minutes (0 = no fallback estimate: until stays 0). */
  cooldownMinutes: number
  prev?: CooldownEntry
  error?: ErrorLike | null
  hint?: ResetHint | null
  gapHours?: number
  /** Learned window for this account (state.recovery[label].windowMs). */
  learnedWindowMs?: number
  /** OpenCode free limits are daily ("today's free messages"); reset at 00:00 UTC. */
  dailyUtc?: boolean
  now?: number
}

/** Hours since the account's last free limit -> recovery window. Learned from real recoveries:
 *  1 h -> 2 h, 2-4 h -> 4 h, 5-11 h -> 12 h, 12-23 h -> 18 h, 24 h+ -> 24 h. */
export function learnedWindowMs(hours: number): number {
  if (!Number.isFinite(hours) || hours <= 0) return 0
  if (hours <= 1) return 2 * HOUR
  if (hours <= 4) return 4 * HOUR
  if (hours <= 11) return 12 * HOUR
  if (hours <= 23) return 18 * HOUR
  return 24 * HOUR
}

export function normalizeCooldownMode(value: unknown): CooldownMode {
  const v = String(value ?? "").toLowerCase()
  return v === "learned" || v === "estimate" || v === "off" || v === "smart" ? (v as CooldownMode) : "smart"
}

/** Estimate backoff for accounts that keep failing after a cooldown expired: 8 h -> 16 h -> 24 h.
 *  `probeFails` counts windows that ended in a new 429, not every parallel 429 inside one window. */
function estimateBackoffMs(configuredMs: number, probeFails: number): number {
  if (!(configuredMs > 0)) return 0
  const factor = probeFails <= 0 ? 1 : probeFails === 1 ? 2 : 3
  return Math.min(24 * HOUR, configuredMs * factor)
}

/**
 * Decide the cooldown for an account that just hit the free limit. Order (first trustworthy value wins):
 *  1. reset hint reported by the gateway: `resetsAt` field or "resets at …" message text;
 *  2. the account's daily reset time-of-day, learned from a clock-only message ("reset at 21:00");
 *  3. the account's learned recovery window (observed limit -> next success, see state.recovery);
 *  4. the configured `cooldownMinutes` estimate, escalating 8 h -> 16 h -> 24 h on repeated failures.
 * `retryAfterMs` is jittered by OpenCode Console on purpose and is never used as a reset time.
 * Modes: smart = 1-4; learned = 1,3,4 (ignore the message-text daily time); estimate = 4 only;
 * off = no cooldown.
 *
 * Repeated free-limit events for an account that is already cooling (parallel chats, in-flight
 * requests) keep the original `limitedAt`/`until` and only bump `fails`. This used to slide the
 * reset time forward on every repeated 429 (one account ended with `fails: 6` and a reset 3 minutes
 * later than the first hit), which delayed real recoveries and hid the learned window.
 */
export function computeCooldown(input: CooldownInputs): CooldownEntry {
  const now = input.now ?? Date.now()
  const mode = normalizeCooldownMode(input.mode)
  const prev = input.prev
  const fails = Math.max(0, Number(prev?.fails) || 0) + 1
  const probeFails = Math.max(0, Number(prev?.probeFails) || 0)
  const nextProbeFails = prev ? probeFails + 1 : 0
  // Keep the first limit of the streak across late probes: a 13.8 h late 429 is still the same
  // exhausted daily quota, not a new one. It resets only after a successful answer (entry deleted).
  const streakStart = Math.max(0, Number(prev?.limitedAt) || 0) || now
  const base: CooldownEntry = { limitedAt: streakStart, until: 0, fails, probeFails: nextProbeFails }
  const configuredMs = Math.max(0, Math.min(1440, Math.round(Number(input.cooldownMinutes) || 0))) * MINUTE
  const hint = input.hint !== undefined ? input.hint : parseResetHint(input.error ?? null, now)
  const hintUntil = hint && hint.until > now ? hint.until : 0
  const dailyMin =
    hint?.dailyMin !== undefined ? hint.dailyMin : prev && prev.dailyMin !== undefined ? prev.dailyMin : undefined
  const gapHours = input.gapHours !== undefined ? input.gapHours : prev?.gapHours
  const gapPart = gapHours !== undefined ? { gapHours } : {}

  if (mode === "off") return base

  // A repeated limit while the account is still cooling must not move the reset window. Trust a
  // real reset hint if the new error carries one; otherwise preserve the previous estimate exactly.
  const prevUntil = Math.max(0, Number(prev?.until) || 0)
  if (prev && prevUntil > now) {
    const until = hintUntil > 0 ? hintUntil : prevUntil
    if (hintUntil > 0) {
      return {
        ...prev,
        until,
        fails,
        source: hint?.source === "resetsAt" ? "hint-resetsAt" : "hint-message",
        hintUntil,
        hintSource: hint?.source,
        ...(hint?.text ? { hintText: hint.text } : {}),
        ...(dailyMin !== undefined ? { dailyMin } : {}),
        ...gapPart,
      }
    }
    return { ...prev, fails, ...gapPart }
  }

  // Daily free quota: OpenCode Console resets meters at 00:00 UTC ("Resets at midnight UTC").
  // First window: next midnight UTC. A failed midnight probe is retried at the rolling 24 h mark
  // (original limit + 24 h), then quarantined for a day instead of probing every request.
  if (mode === "smart" && input.dailyUtc && !(prev && prevUntil > 0)) {
    const until = nextMidnightUtc(now)
    if (until > now + 30 * MINUTE) return { ...base, until, source: "daily-utc", ...gapPart }
  }
  if (mode === "smart" && input.dailyUtc && prev?.source === "daily-utc" && prevUntil > 0 && prevUntil <= now) {
    // First failed midnight probe: retry at the rolling 24 h mark (a limit at 05:36 UTC may be a
    // rolling daily quota, not the UTC midnight reset). Second failure: quarantine for a day.
    const floor = now + 10 * MINUTE
    const candidate = Math.max(streakStart + DAY, floor)
    const until = nextProbeFails >= 2 || candidate <= floor ? now + DAY : candidate
    return { ...base, until, source: "daily-utc", ...gapPart }
  }

  // 1) explicit hint from the gateway error / message
  if (mode !== "estimate" && hintUntil) {
    return {
      ...base,
      until: hintUntil,
      source: hint?.source === "resetsAt" ? "hint-resetsAt" : "hint-message",
      hintUntil,
      hintSource: hint?.source,
      ...(hint?.text ? { hintText: hint.text } : {}),
      ...(dailyMin !== undefined ? { dailyMin } : {}),
      ...gapPart,
    }
  }

  // estimate mode: configured estimate with failure backoff, anchored to the previous window end
  if (mode === "estimate") {
    const ms = estimateBackoffMs(configuredMs, nextProbeFails)
    const baseUntil = prevUntil > 0 ? prevUntil : now
    const until = ms > 0 ? Math.max(now + 2 * HOUR, baseUntil + ms) : 0
    return { ...base, until, source: "estimate", ...gapPart }
  }

  // 2) daily reset time-of-day learned from a clock-only message
  if (mode === "smart" && dailyMin !== undefined) {
    const until = nextDailyOccurrence(dailyMin, now)
    if (until && until > now) return { ...base, until, source: "daily", dailyMin, ...gapPart }
  }

  // 3) learned recovery window of this account
  const learned = input.learnedWindowMs ?? prev?.recoveryMs
  if (Number.isFinite(learned) && Number(learned) > 0) {
    return { ...base, until: now + clampRecoveryMs(Number(learned)), source: "learned", ...gapPart }
  }

  // 4) configured default estimate (0 = don't track), escalating on repeated failures.
  // Anchor to the previous window end so a late probe does not push the reset far into the future.
  const ms = estimateBackoffMs(configuredMs, nextProbeFails)
  const baseUntil = prevUntil > 0 ? prevUntil : now
  const until = ms > 0 ? Math.max(now + 2 * HOUR, baseUntil + ms) : 0
  return { ...base, until, source: "estimate", ...gapPart }
}

/** A hint is accepted only when it is in (now + 30 s, now + 48 h]. */
export const RESET_HINT_MIN_AHEAD = 30_000
export const RESET_HINT_MAX_AHEAD = 48 * HOUR

export function clampRecoveryMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0
  return Math.round(Math.min(24 * HOUR, Math.max(30 * MINUTE, ms)))
}

// ---- date/time values ---------------------------------------------------------------------------

/** Parse an absolute reset value: ISO string, epoch ms, epoch seconds, or a numeric string. */
export function parseResetValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e11 && value < 1e14) return Math.round(value) // epoch ms
    if (value > 1e8 && value <= 1e11) return Math.round(value * 1000) // epoch seconds
    return null
  }
  if (typeof value !== "string") return null
  const s = value.trim()
  if (!s) return null
  if (/^\d{10,13}$/.test(s)) return parseResetValue(Number(s))
  // ISO 8601 with an explicit zone (or JS-parseable date containing a year and a clock)
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)
    const t = withZone ? Date.parse(s.replace(" ", "T")) : new Date(s.replace(" ", "T")).getTime()
    if (Number.isFinite(t)) return t
  }
  return null
}

function validHint(until: number | null, now: number): number | null {
  if (until === null || !Number.isFinite(until)) return null
  if (until <= now + RESET_HINT_MIN_AHEAD) return null
  if (until > now + RESET_HINT_MAX_AHEAD) return null
  return until
}

// ---- `resetsAt` fields in JSON / metadata --------------------------------------------------------

const RESET_KEYS = /^(resets?At|resets?_at|reset_time|resetTime)$/i

function findResetField(value: unknown, depth: number): unknown {
  if (depth > 6 || value === null || value === undefined) return undefined
  if (typeof value === "string") {
    const s = value.trim()
    if (s.startsWith("{") || s.startsWith("[")) {
      try {
        return findResetField(JSON.parse(s), depth + 1)
      } catch {
        return undefined
      }
    }
    return undefined
  }
  if (typeof value !== "object") return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findResetField(item, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  const obj = value as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (RESET_KEYS.test(key)) {
      const v = obj[key]
      if (v !== null && v !== undefined && typeof v !== "object") return v
    }
  }
  for (const key of Object.keys(obj)) {
    const found = findResetField(obj[key], depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

// ---- message text parsing -----------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
}

function localTime(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number {
  return new Date(y, mo - 1, d, h, mi, s, 0).getTime()
}

function hour24(h: number, ampm?: string): number | null {
  if (h < 0 || h > 23) return null
  if (!ampm) return h
  const p = ampm.toLowerCase().replace(/\./g, "")
  if (p !== "am" && p !== "pm") return h
  if (h < 1 || h > 12) return null
  if (p === "am") return h === 12 ? 0 : h
  return h === 12 ? 12 : h + 12
}

type Clock = { h: number; m: number; s: number; ampm?: string }
type DateParts = { y: number; mo: number; d: number }

function findClock(text: string): { clock: Clock; index: number } | null {
  // 21:00[:30] [AM|PM] first, then "8 PM" / "8pm"
  let m = /(?:^|[^\d:])(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/i.exec(text)
  if (m) {
    const h = hour24(Number(m[1]), m[4])
    const mi = Number(m[2])
    const s = Number(m[3] ?? 0)
    if (h !== null && mi >= 0 && mi < 60 && s >= 0 && s < 60) {
      return { clock: { h, m: mi, s, ampm: m[4] }, index: m.index }
    }
  }
  m = /(?:^|[^\d:])(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/i.exec(text)
  if (m) {
    const h = hour24(Number(m[1]), m[2])
    if (h !== null) return { clock: { h, m: 0, s: 0, ampm: m[2] }, index: m.index }
  }
  return null
}

function findDate(text: string, now: number): { parts: DateParts; index: number; end: number; zoned?: number } | null {
  // ISO-ish date (optionally with time and zone)
  let m = /(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?\s*(Z|[+-]\d{2}:?\d{2})?)?/i.exec(text)
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      if (m[4] !== undefined) {
        const h = Number(m[4]), mi = Number(m[5]), s = Number(m[6] ?? 0)
        if (m[7]) {
          const iso = `${m[1]}-${m[2]}-${m[3]}T${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")}${m[7]}`
          const t = Date.parse(iso)
          if (Number.isFinite(t)) return { parts: { y, mo, d }, index: m.index, end: m.index + m[0].length, zoned: t }
        }
        return { parts: { y, mo, d }, index: m.index, end: m.index + m[0].length }
      }
      return { parts: { y, mo, d }, index: m.index, end: m.index + m[0].length }
    }
  }
  // Month name: "Oct 28, 2026" / "October 28 2026" / "28 Oct 2026"
  m = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/.exec(text)
  if (m && MONTHS[m[1].toLowerCase()]) {
    const d = Number(m[2])
    if (d >= 1 && d <= 31) return { parts: { y: Number(m[3]), mo: MONTHS[m[1].toLowerCase()], d }, index: m.index, end: m.index + m[0].length }
  }
  m = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/.exec(text)
  if (m && MONTHS[m[2].toLowerCase()]) {
    const d = Number(m[1])
    if (d >= 1 && d <= 31) return { parts: { y: Number(m[3]), mo: MONTHS[m[2].toLowerCase()], d }, index: m.index, end: m.index + m[0].length }
  }
  // Numeric: 10/29/2026 (US), 30/10/2026 or 30.10.2026 (EU), optional year-less "10/29"
  m = /(?:^|[^\d])(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?(?!\d)/.exec(text)
  if (m && m[1] && m[2]) {
    const a = Number(m[1]), b = Number(m[2])
    if (a >= 1 && a <= 31 && b >= 1 && b <= 31) {
      let y = m[3] ? Number(m[3]) : new Date(now).getFullYear()
      if (m[3] && m[3].length === 2) y += 2000
      const cands: DateParts[] = []
      if (a > 12 && b <= 12) cands.push({ y, mo: b, d: a }) // dd/mm
      else if (b > 12 && a <= 12) cands.push({ y, mo: a, d: b }) // mm/dd
      else {
        cands.push({ y, mo: a, d: b }) // mm/dd first (US month names dominate the messages)
        if (a !== b) cands.push({ y, mo: b, d: a })
      }
      // with a clock present later, prefer a candidate that is plausibly in the future
      let best: DateParts | null = null
      let bestDelta = Infinity
      const clock = findClock(text)
      for (const c of cands) {
        if (c.mo < 1 || c.mo > 12 || c.d < 1 || c.d > 31) continue
        const base = localTime(c.y, c.mo, c.d, clock?.clock.h ?? 23, clock?.clock.m ?? 59, 0)
        // a date-only candidate is acceptable through the end of the day
        const delta = base + 1 - now
        const future = delta > -DAY
        const score = future ? Math.abs(delta) : Math.abs(delta) + 100 * DAY
        if (future && score < bestDelta) {
          best = c
          bestDelta = score
        } else if (!best && score < bestDelta) {
          best = c
          bestDelta = score
        }
      }
      if (best) return { parts: best, index: m.index, end: m.index + m[0].length }
    }
  }
  return null
}

type ParsedText = { until: number; dailyMin?: number }

function parseResetTextDetailed(fragment: string, now: number): ParsedText | null {
  let text = String(fragment ?? "").trim()
  if (!text) return null
  // cut at sentence end: a period not part of a number, followed by whitespace/end
  const cut = /(?<!\d)\.(?=\s|$)/.exec(text)
  if (cut && cut.index > 0) text = text.slice(0, cut.index)
  text = text.replace(/[.,;:\s]+$/, "").trim()
  if (!text) return null

  // relative "in N minutes/hours"
  const rel = /\bin\s+(\d+(?:\.\d+)?)\s*(s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?|hrs?|days?)\b/i.exec(text)
  if (rel) {
    const n = Number(rel[1])
    const u = rel[2].toLowerCase()
    const unit = u.startsWith("d") ? DAY : u.startsWith("h") ? HOUR : u.startsWith("s") ? 1000 : MINUTE
    const until = now + Math.round(n * unit)
    // "in N ..." is relative: not a daily time-of-day
    return validHint(until, now) === null ? null : { until }
  }

  const date = findDate(text, now)
  const clock = findClock(text)
  if (date?.zoned !== undefined) return validHint(date.zoned, now) === null ? null : { until: date.zoned }
  if (date) {
    const p = date.parts
    if (!clock) {
      const endOfDay = localTime(p.y, p.mo, p.d, 23, 59, 59)
      // date without a clock: accept when it is today/future; treat as the end of that day
      return validHint(endOfDay, now) === null ? null : { until: endOfDay }
    }
    const c = clock.clock
    const until = localTime(p.y, p.mo, p.d, c.h, c.m, c.s)
    return validHint(until, now) === null ? null : { until }
  }
  if (clock) {
    const c = clock.clock
    const d = new Date(now)
    let until = localTime(d.getFullYear(), d.getMonth() + 1, d.getDate(), c.h, c.m, c.s)
    if (until <= now + RESET_HINT_MIN_AHEAD) {
      const t = new Date(now)
      t.setDate(t.getDate() + 1)
      until = localTime(t.getFullYear(), t.getMonth() + 1, t.getDate(), c.h, c.m, c.s)
    }
    return validHint(until, now) === null ? null : { until, dailyMin: c.h * 60 + c.m }
  }
  return null
}

/** Parse the text after "reset(s) at ..." (or a whole message) into an absolute local timestamp. */
export function parseResetText(fragment: string, now: number): number | null {
  const parsed = parseResetTextDetailed(fragment, now)
  return parsed ? parsed.until : null
}

/** Next local occurrence of a minutes-of-day clock time (today, or tomorrow when already passed). */
export function nextDailyOccurrence(dailyMin: number, now: number): number | null {
  const m = Math.round(Number(dailyMin))
  if (!Number.isFinite(m) || m < 0 || m >= 24 * 60) return null
  const h = Math.floor(m / 60)
  const mi = m % 60
  const d = new Date(now)
  let until = localTime(d.getFullYear(), d.getMonth() + 1, d.getDate(), h, mi, 0)
  if (until <= now + RESET_HINT_MIN_AHEAD) {
    const t = new Date(now)
    t.setDate(t.getDate() + 1)
    until = localTime(t.getFullYear(), t.getMonth() + 1, t.getDate(), h, mi, 0)
  }
  return until
}

/** Next 00:00 UTC. OpenCode Console meters use "midnight UTC"; the free daily quota follows it. */
export function nextMidnightUtc(now: number): number {
  const d = new Date(now)
  let until = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0)
  if (until <= now + RESET_HINT_MIN_AHEAD) until += DAY
  return until
}

// ---- public extraction --------------------------------------------------------------------------

const RESET_PHRASE =
  /(?:resets?|resetting|reset\s+time|will\s+reset|reset\s+again|сброс\w*|сбросит\w*|обнул\w*)\s*(?:at|on|в|на)?\s*[:=]?\s*([^\n]+)/i

/** Find a human `message` string inside a parsed JSON error envelope (for text hints). */
function findMessageText(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || value === null || value === undefined || typeof value !== "object") return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findMessageText(item, depth + 1)
      if (found) return found
    }
    return undefined
  }
  const obj = value as Record<string, unknown>
  for (const key of ["message", "detail", "error_description", "description"]) {
    const v = obj[key]
    if (typeof v === "string" && v.length > 0) return v
  }
  for (const key of Object.keys(obj)) {
    const v = obj[key]
    if (v && typeof v === "object") {
      const found = findMessageText(v, depth + 1)
      if (found) return found
    }
  }
  return undefined
}

/** Extract a reset hint from a message string: a `resetsAt`-like field, or "resets at …" text. */
export function hintFromText(text: string, now = Date.now()): ResetHint | null {
  const raw = String(text ?? "")
  if (!raw) return null

  const plain = raw.trim()
  const isJson = plain.startsWith("{") || plain.startsWith("[")

  // 1) `resetsAt`-like fields. Inside a real JSON body prefer the structured walk (a human message
  //    field such as "It resets at <date>" is read later as text, not as a field value).
  if (isJson) {
    try {
      const field = findResetField(JSON.parse(raw), 0)
      if (field !== undefined) {
        const v = parseResetValue(field)
        const until = validHint(v, now)
        if (until !== null) return { until, source: "resetsAt", text: String(field).slice(0, 120) }
      }
    } catch {}
  } else {
    const inline = /"?(resets?At|resets?_at|reset_time|resetTime)"?\s*[:=]\s*"?([^",}\s]+)"?/i.exec(raw)
    if (inline) {
      const v = parseResetValue(inline[2])
      const until = validHint(v, now)
      if (until !== null) return { until, source: "resetsAt", text: inline[0].slice(0, 120) }
    }
  }

  // 2) "resets at <when>" phrase in the message
  const m = RESET_PHRASE.exec(raw)
  if (m) {
    const frag = m[1].replace(/^["'«\s]+/, "")
    const parsed = parseResetTextDetailed(frag, now)
    if (parsed) {
      return {
        until: parsed.until,
        source: "message",
        text: frag.slice(0, 120),
        ...(parsed.dailyMin !== undefined ? { dailyMin: parsed.dailyMin } : {}),
      }
    }
  }
  // JSON bodies: the human message may be inside a string value ("message": "… resets at 21:00")
  if (isJson) {
    try {
      const found = findMessageText(JSON.parse(raw))
      if (found) {
        const hint = hintFromText(found, now)
        if (hint) return hint
      }
    } catch {}
  }
  // 3) the whole message may be just a date/time after the word "reset" far from the phrase pattern
  if (/\breset/i.test(raw) || /сброс/i.test(raw)) {
    const until = parseResetText(raw, now)
    if (until !== null) return { until, source: "message", text: raw.slice(0, 120) }
  }
  return null
}

export type ErrorLike = {
  type?: string
  message?: string
  body?: string
  retryAfterMs?: number
  response?: { body?: string }
  metadata?: unknown
  cause?: unknown
}

/** Extract a reset hint from an OpenCode session error object (retry hook event.error). */
export function parseResetHint(err: ErrorLike | null | undefined, now = Date.now()): ResetHint | null {
  if (!err || typeof err !== "object") return null

  // 1) structured fields: response body JSON, metadata, raw body
  const sources: unknown[] = []
  if (err.response && typeof err.response === "object") sources.push(err.response.body)
  if (err.body !== undefined) sources.push(err.body)
  if (err.metadata !== undefined) sources.push(err.metadata)
  for (const src of sources) {
    if (src === undefined || src === null) continue
    const field = findResetField(src, 0)
    if (field !== undefined) {
      const v = parseResetValue(field)
      const until = validHint(v, now)
      if (until !== null) return { until, source: "resetsAt", text: String(field).slice(0, 120) }
    }
  }

  // 2) message text (and the response body text, which may carry the human message)
  const texts: string[] = []
  if (typeof err.message === "string") texts.push(err.message)
  if (typeof err.body === "string") texts.push(err.body)
  if (err.response && typeof err.response === "object" && typeof err.response.body === "string") {
    texts.push(err.response.body)
  }
  for (const text of texts) {
    const hint = hintFromText(text, now)
    if (hint) return hint
  }
  // 3) nested cause
  const cause = err.cause as ErrorLike | undefined
  if (cause && typeof cause === "object") return parseResetHint(cause, now)
  return null
}

/** Human-readable label for the hint (for the log and the UI). */
export function describeHint(hint: ResetHint | null): string {
  if (!hint) return ""
  const when = new Date(hint.until).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
  return `${when} (${hint.source}${hint.text ? `: ${hint.text}` : ""})`
}
