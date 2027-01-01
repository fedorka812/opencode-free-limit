// Unit tests for cooldown.ts: run with `node scripts/test-cooldown.ts` (Node 22.18+/23+ strips TS types)
// or `bun scripts/test-cooldown.ts`. No dependencies.

import {
  hintFromText,
  parseResetHint,
  parseResetText,
  parseResetValue,
  clampRecoveryMs,
  computeCooldown,
  describeHint,
  learnedWindowMs,
  nextDailyOccurrence,
  nextMidnightUtc,
  normalizeCooldownMode,
  RESET_HINT_MAX_AHEAD,
} from "../cooldown.ts"

let failed = 0
function check(name: string, cond: boolean, extra?: unknown) {
  if (cond) return
  failed++
  console.error("FAIL", name, extra === undefined ? "" : JSON.stringify(extra))
}

// Fixed "now": 2026-12-31 12:00 local time
const now = new Date(2026, 11, 31, 12, 0, 0, 0).getTime()
const at = (d: number, h: number, m = 0, s = 0) => new Date(2026, 11, d, h, m, s, 0).getTime()
const near = (a: number | null | undefined, b: number) => typeof a === "number" && Math.abs(a - b) <= 1500

// ---- parseResetValue -----------------------------------------------------------------------------
check("iso Z", parseResetValue("2026-12-31T22:00:00.000Z") === Date.parse("2026-12-31T22:00:00.000Z"))
check("iso offset", parseResetValue("2027-01-01T00:30:00+03:00") === Date.parse("2027-01-01T00:30:00+03:00"))
check("epoch ms", parseResetValue(1798831200000) === 1798831200000)
check("epoch seconds", parseResetValue(1798831200) === 1798831200000)
check("numeric string ms", parseResetValue("1798831200000") === 1798831200000)
check("garbage", parseResetValue("soon") === null)
check("small number", parseResetValue(42) === null)

// ---- hintFromText: JSON field ----------------------------------------------------------------
{
  const body = JSON.stringify({
    type: "error",
    error: { type: "FreeUsageLimitError", message: "Free usage limit reached.", resetsAt: "2026-12-31T21:00:00.000Z" },
  })
  const h = hintFromText(body, now)
  check("json resetsAt", !!h && h.source === "resetsAt" && h.until === Date.parse("2026-12-31T21:00:00.000Z"), h)
  const h2 = parseResetHint({ type: "provider.free-limit", response: { body } }, now)
  check("parseResetHint response body", !!h2 && h2.until === Date.parse("2026-12-31T21:00:00.000Z"), h2)
}
{
  const h = parseResetHint({ type: "provider.free-limit", metadata: { resets_at: "2026-12-31T23:00:00+03:00" } }, now)
  check("metadata resets_at", !!h && h.until === Date.parse("2026-12-31T23:00:00+03:00"), h)
}
{
  // epoch ms field inside a stringified body, nested
  const h = hintFromText('{"error":{"details":{"resetsAt":' + at(31, 22) + '}}}', now)
  check("nested epoch resetsAt", !!h && h.until === at(31, 22), h)
}

// ---- hintFromText: message phrasing variants from real reports --------------------------------
{
  const h = hintFromText("You've used today's free messages. They reset at 21:00.", now)
  check("today 21:00", !!h && h.source === "message" && near(h.until, at(31, 21)), h)
}
{
  const nowOct28 = new Date(2026, 9, 28, 10, 0).getTime() // the day those reports were written
  const h = hintFromText("You've used today's free messages. They reset at 5:30 AM · 10/29/2026.", nowOct28)
  check("5:30 AM · 10/29/2026", !!h && near(h.until, new Date(2026, 9, 29, 5, 30).getTime()), h)
  const h2 = hintFromText("You've used today's free messages. They reset at Oct 28, 2026, 8:00 PM.", nowOct28)
  check("Oct 28, 2026, 8:00 PM", !!h2 && near(h2.until, new Date(2026, 9, 28, 20, 0).getTime()), h2)
  // the same historical dates are rejected when "now" is later (stale hint)
  check("stale historical date rejected", hintFromText("They reset at Oct 28, 2026, 8:00 PM.", now) === null)
}
{
  const h = hintFromText("Your free messages reset at 7:20 PM.", now)
  check("7:20 PM", !!h && near(h.until, at(31, 19, 20)), h)
}
{
  // time already passed today -> tomorrow
  const h = hintFromText("Your free messages reset at 6:00 AM.", now)
  check("6:00 AM -> tomorrow", !!h && near(h.until, new Date(2027, 0, 1, 6, 0).getTime()), h)
}
{
  const h = hintFromText("Free usage limit reached. Free usage resets in 2 hours.", now)
  check("relative in 2 hours", !!h && near(h.until, now + 2 * 3600_000), h)
}
{
  const h = hintFromText("Free models will reset at 2026-12-31T23:00:00Z", now)
  check("ISO in phrase", !!h && h.until === Date.parse("2026-12-31T23:00:00Z"), h)
}
{
  const h = hintFromText("Free usage limit reached. It resets at 30.12.2026 03:00.", now)
  check("past date rejected", h === null, h)
}
{
  const h = hintFromText("Free usage limit reached. They reset at 12/31/2026, 11:45 PM", now)
  check("us numeric with clock", !!h && near(h.until, at(31, 23, 45)), h)
}
{
  const h = hintFromText("Free usage limit reached. They reset at 31/12/2026 23:45", now)
  check("eu numeric with clock", !!h && near(h.until, at(31, 23, 45)), h)
}
{
  // the current plain gateway message carries no reset time -> null (falls back to estimates)
  const h = hintFromText(
    "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go?utm_source=gateway&utm_medium=refusal&utm_campaign=free-limit",
    now,
  )
  check("plain gateway message has no hint", h === null, h)
}
{
  // retryAfterMs alone is jittered and must never be used as the reset time
  const h = parseResetHint({ type: "provider.free-limit", message: "Free usage limit reached.", retryAfterMs: 4000000 }, now)
  check("retryAfterMs ignored", h === null, h)
  const h2 = parseResetHint({ type: "provider.free-limit", message: "Free usage limit reached.", retryAfterMs: 72 * 60000 }, now)
  check("retryAfterMs 72m ignored", h2 === null, h2)
  const h3 = parseResetHint({ type: "provider.free-limit", message: "Free usage limit reached.", retryAfterMs: 1800000 }, now)
  check("retryAfterMs 30m ignored (jitter range)", h3 === null, h3)
}

// ---- bounds -----------------------------------------------------------------------------------------
{
  const far = new Date(now + RESET_HINT_MAX_AHEAD + 3600_000).toISOString()
  check("too far rejected", parseResetHint({ metadata: { resetsAt: far } }, now) === null)
  const soon = new Date(now + 5_000).toISOString()
  check("too soon rejected", parseResetHint({ metadata: { resetsAt: soon } }, now) === null)
}
check("clamp min 30m", clampRecoveryMs(1000) === 30 * 60000)
check("clamp max 24h", clampRecoveryMs(99 * 3600_000) === 24 * 3600_000)
check("clamp mid", clampRecoveryMs(5 * 3600_000) === 5 * 3600_000)
check("describe", describeHint({ until: at(31, 21), source: "message", text: "21:00" }).includes("message"))
check("parseResetText plain", parseResetText("21:00", now) === at(31, 21))

// ---- daily time-of-day ------------------------------------------------------------------------
{
  const h = hintFromText("You've used today's free messages. They reset at 21:00.", now)
  check("dailyMin from clock-only message", !!h && h.dailyMin === 21 * 60, h)
  const h2 = hintFromText("They reset at 5:30 AM · 10/29/2026.", new Date(2026, 9, 28, 10, 0).getTime())
  check("no dailyMin when full date", !!h2 && h2.dailyMin === undefined, h2)
  const next = nextDailyOccurrence(21 * 60, now)
  check("nextDailyOccurrence later today", next === at(31, 21), next)
  const nextPast = nextDailyOccurrence(6 * 60, now)
  check("nextDailyOccurrence tomorrow", nextPast === new Date(2027, 0, 1, 6, 0).getTime(), nextPast)
}

// ---- computeCooldown: sources, ordering and modes ----------------------------------------------
{
  const H = 3600_000
  const base = { mode: "smart" as const, cooldownMinutes: 480, now }

  // 1) explicit resetsAt field wins over everything
  const errField = { type: "provider.free-limit", response: { body: JSON.stringify({ error: { resetsAt: "2026-12-31T21:00:00" } }) } }
  const c1 = computeCooldown({ ...base, error: errField as any, learnedWindowMs: 4 * H })
  check("resetsAt wins", c1.source === "hint-resetsAt" && c1.until === at(31, 21), c1)
  check("resetsAt keeps hintUntil", c1.hintUntil === at(31, 21) && c1.hintSource === "resetsAt", c1)

  // 2) message text hint
  const errMsg = { type: "provider.free-limit", message: "You've used today's free messages. They reset at 22:30." }
  const c2 = computeCooldown({ ...base, error: errMsg as any, learnedWindowMs: 4 * H })
  check("message hint wins over learned", c2.source === "hint-message" && c2.until === at(31, 22, 30) && c2.dailyMin === 22 * 60 + 30, c2)

  // 3) plain gateway message + daily time learned earlier -> next occurrence of that daily time
  const errPlain = {
    type: "provider.free-limit",
    message: "Free usage limit reached. Free models work in OpenCode; subscribe to OpenCode Go to keep going.",
    retryAfterMs: 70 * 60000,
  }
  const c3 = computeCooldown({ ...base, error: errPlain as any, prev: { limitedAt: now - 5 * H, until: 0, fails: 1, dailyMin: 20 * 60 }, learnedWindowMs: 4 * H })
  check("daily time next occurrence", c3.source === "daily" && c3.until === at(31, 20), c3)
  check("retryAfterMs not used (daily)", c3.until !== now + 70 * 60000)

  // 4) plain message, no daily time -> learned window
  const c4 = computeCooldown({ ...base, error: errPlain as any, learnedWindowMs: 6 * H })
  check("learned window", c4.source === "learned" && c4.until === now + 6 * H, c4)
  // 4b) learned window clamped to [30 min, 24 h]
  const c4b = computeCooldown({ ...base, error: errPlain as any, learnedWindowMs: 1000 })
  check("learned clamped min", c4b.until === now + 30 * 60000, c4b)
  const c4c = computeCooldown({ ...base, error: errPlain as any, learnedWindowMs: 500 * H })
  check("learned clamped max", c4c.until === now + 24 * H, c4c)

  // 5) nothing learned -> estimate cooldownMinutes
  const c5 = computeCooldown({ ...base, error: errPlain as any })
  check("estimate fallback", c5.source === "estimate" && c5.until === now + 480 * 60000, c5)
  const c5b = computeCooldown({ ...base, cooldownMinutes: 120, error: errPlain as any })
  check("estimate custom minutes", c5b.until === now + 120 * 60000, c5b)

  // 6) modes
  const c6 = computeCooldown({ ...base, mode: "estimate", error: errMsg as any, learnedWindowMs: 4 * H })
  check("estimate mode ignores hints", c6.source === "estimate" && c6.until === now + 480 * 60000, c6)
  const c7a = computeCooldown({ ...base, mode: "learned", error: errMsg as any, prev: { limitedAt: now - 9 * H, until: 0, fails: 1, dailyMin: 22 * 60 + 30 }, learnedWindowMs: 4 * H })
  check("learned mode still uses explicit message text", c7a.source === "hint-message" && c7a.until === at(31, 22, 30), c7a)
  const c7 = computeCooldown({ ...base, mode: "learned", error: errPlain as any, prev: { limitedAt: now - 9 * H, until: 0, fails: 1, dailyMin: 20 * 60 }, learnedWindowMs: 4 * H })
  check("learned mode ignores stored daily time", c7.source === "learned" && c7.until === now + 4 * H, c7)
  const c7smart = computeCooldown({ ...base, mode: "smart", error: errPlain as any, prev: { limitedAt: now - 9 * H, until: 0, fails: 1, dailyMin: 20 * 60 }, learnedWindowMs: 4 * H })
  check("smart mode prefers stored daily time over learned", c7smart.source === "daily" && c7smart.until === at(31, 20), c7smart)
  const c7b = computeCooldown({ ...base, mode: "learned", error: errMsg as any })
  check("learned mode still uses explicit message text", c7b.source === "hint-message" && c7b.until === at(31, 22, 30), c7b)
  const c8 = computeCooldown({ ...base, mode: "off", error: errField as any })
  check("off mode: no cooldown", c8.until === 0 && c8.source === undefined, c8)
  const c9 = computeCooldown({ ...base, cooldownMinutes: 0, error: errPlain as any })
  check("cooldownMinutes=0 -> no estimate", c9.until === 0 && c9.source === "estimate", c9)

  // fails counter increments; gapHours carried
  const c10 = computeCooldown({ ...base, error: errPlain as any, prev: { limitedAt: now - 9 * H, until: 0, fails: 2 }, gapHours: 9 })
  check("fails increments", c10.fails === 3, c10)
  check("gapHours kept", c10.gapHours === 9, c10)

  // 7) repeated limits while still cooling do not slide the reset window forward
  const c11 = computeCooldown({ ...base, error: errPlain as any })
  const c11repeat = computeCooldown({ ...base, now: now + 5 * 60000, error: errPlain as any, prev: c11 })
  check("repeat keeps until", c11repeat.until === c11.until, c11repeat)
  check("repeat keeps limitedAt", c11repeat.limitedAt === c11.limitedAt, c11repeat)
  check("repeat increments fails", c11repeat.fails === 2, c11repeat)
  check("repeat does not inflate probeFails", c11repeat.probeFails === 0, c11repeat)
  const c11hint = computeCooldown({
    ...base,
    now: now + 5 * 60000,
    error: { type: "provider.free-limit", metadata: { resetsAt: new Date(at(31, 23)).toISOString() } } as any,
    prev: c11,
  })
  check("repeat accepts a real resetsAt hint", c11hint.until === at(31, 23), c11hint)

  // 8) after the estimated window expired, repeated failures back off: 8 h -> 16 h -> 24 h.
  // The next window is anchored to the previous window end, so a late probe does not overshoot.
  const c12 = computeCooldown({ ...base, error: errPlain as any, prev: { limitedAt: now - 9 * H, until: now - 5 * H, fails: 1 } })
  check("expired estimate backoff anchored (11h left)", c12.until === now + 11 * H && c12.source === "estimate", c12)
  const c12b = computeCooldown({ ...base, error: errPlain as any, prev: { limitedAt: now - 9 * H, until: now - H, fails: 2, probeFails: 1 } })
  check("expired estimate backoff 24h anchored", c12b.until === now + 23 * H && c12b.source === "estimate", c12b)
  const c12c = computeCooldown({ ...base, error: errPlain as any, prev: { limitedAt: now - 9 * H, until: now - H, fails: 90, probeFails: 90 } })
  check("backoff capped at 24h window", c12c.until === now + 23 * H, c12c)
  const c12d = computeCooldown({ ...base, error: errPlain as any, prev: { limitedAt: now - 9 * H, until: now - 9 * H, fails: 3, probeFails: 3 } })
  check("stale window floors at now+2h", c12d.until >= now + 2 * H, c12d)

  // 9) daily free quota: first window is next midnight UTC; a failed midnight probe retries at
  // the rolling 24 h mark (original limit + 24 h), then quarantines for a day.
  const utcNoon = Date.UTC(2026, 11, 31, 12, 0, 0, 0)
  check("nextMidnightUtc", nextMidnightUtc(utcNoon) === Date.UTC(2027, 0, 1, 0, 0, 0, 0), nextMidnightUtc(utcNoon))
  const c13 = computeCooldown({ ...base, now: utcNoon, dailyUtc: true, error: errPlain as any })
  check("daily-utc first window", c13.source === "daily-utc" && c13.until === Date.UTC(2027, 0, 1, 0, 0, 0, 0), c13)
  const late = Date.UTC(2027, 0, 1, 17, 0, 0, 0)
  const c14 = computeCooldown({
    ...base,
    now: late,
    dailyUtc: true,
    error: errPlain as any,
    prev: { limitedAt: Date.UTC(2027, 0, 1, 3, 11, 0, 0), until: Date.UTC(2027, 0, 1, 11, 11, 0, 0), fails: 2, probeFails: 0, source: "daily-utc" },
  })
  check("daily-utc failed probe -> rolling 24h", c14.source === "daily-utc" && c14.until === Date.UTC(2027, 0, 2, 3, 11, 0, 0), c14)
  const nearMark = Date.UTC(2027, 0, 2, 3, 0, 0, 0)
  const c14b = computeCooldown({
    ...base,
    now: nearMark,
    dailyUtc: true,
    error: errPlain as any,
    prev: { limitedAt: nearMark - (23 * H + 49 * 60000), until: nearMark - 60000, fails: 1, probeFails: 0, source: "daily-utc" },
  })
  check("daily-utc first failure retries at 24h mark", c14b.until === nearMark + 11 * 60000, c14b)
  const c15 = computeCooldown({
    ...base,
    now: Date.UTC(2027, 0, 2, 4, 0, 0, 0),
    dailyUtc: true,
    error: errPlain as any,
    prev: { limitedAt: Date.UTC(2027, 0, 1, 3, 11, 0, 0), until: Date.UTC(2027, 0, 2, 3, 11, 0, 0), fails: 3, probeFails: 2, source: "daily-utc" },
  })
  check("daily-utc second failure quarantines", c15.until === Date.UTC(2027, 0, 3, 4, 0, 0, 0), c15)

  // learnedWindowMs mapping
  check("learned 1h -> 2h", learnedWindowMs(1) === 2 * H)
  check("learned 3h -> 4h", learnedWindowMs(3) === 4 * H)
  check("learned 10h -> 12h", learnedWindowMs(10) === 12 * H)
  check("learned 20h -> 18h", learnedWindowMs(20) === 18 * H)
  check("learned 30h -> 24h", learnedWindowMs(30) === 24 * H)
  check("mode normalize", normalizeCooldownMode("LEARNED") === "learned" && normalizeCooldownMode("bogus") === "smart")
}

if (failed) {
  console.error(`\n${failed} check(s) FAILED`)
  process.exit(1)
}
console.log("cooldown.ts: all checks passed")
