/**
 * v1.9.0 — Persian-Calendar.com provider (the selected primary source).
 * ====================================================================
 * WHY THIS SOURCE (research summary — full comparison in docs/CALENDAR.md):
 *   * Data accuracy: lunar/official dates follow the Iranian OFFICIAL
 *     calendar; the 1405 dataset (26 official holiday days, 3 of them
 *     Fridays) cross-checks against the University of Tehran reference
 *     calendar and independent publications; 1406 data exists too (verified
 *     via the site's ICS export).
 *   * is_holiday flag separates REAL holidays from mere occasions.
 *   * Categories: national / religious / cultural / global.
 *   * Free, NO API key (nothing secret to leak), documented rate limits
 *     (429 + Retry-After) and CORS; terms ask for attribution, not payment.
 *   * Bulk year endpoint (one request per year for holidays).
 *
 * API notes implemented here:
 *   * GET /api/holidays?year=N  → official holidays of Jalali year N.
 *   * GET /api/events?year=N&month_sh=M → occasions of that month; events
 *     with is_holiday=true are ALSO returned there but are already covered
 *     by the holidays endpoint — filtered out here (no duplicates).
 *   * CRITICAL GUARD: for years the API does not serve it silently falls
 *     back to the CURRENT year while HTTP 200 (observed live) — so the
 *     response's own `year` field is validated against the request and a
 *     mismatch is treated as "year not available", never as wrong data.
 *   * The API asks server-side callers to identify themselves → a honest
 *     User-Agent; responses carry Cache-Control which we respect by not
 *     re-fetching within a sync (one request per year/month, no loops).
 */

import { tryJalaliToMarker } from '../time'
import {
  normalizeCategory,
  type CalendarProvider,
  type ProviderEvent,
  type ProviderMonthPayload,
  type ProviderYearPayload,
} from './types'

const BASE = 'https://www.persian-calendar.com/api'
const USER_AGENT = 'HozorPlus/1.9.2 (+https://github.com/P3D4AM/novin-rahzan)'
const FETCH_TIMEOUT_MS = 20_000
/** One retry on transient network/5xx errors — NOT on 4xx (those are real answers). */
const RETRIES = 1

export class ProviderUnavailableError extends Error {
  constructor(
    message: string,
    /** machine-readable: TIMEOUT | NETWORK | RATE_LIMITED | HTTP_x | YEAR_MISMATCH | BAD_PAYLOAD */
    readonly code: string,
  ) {
    super(message)
    this.name = 'ProviderUnavailableError'
  }
}

async function apiGet(path: string): Promise<unknown> {
  let lastErr: unknown = null
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS)
    try {
      const res = await fetch(`${BASE}${path}`, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: ac.signal,
        cache: 'no-store',
      })
      if (res.status === 429 || res.status === 403) {
        const retryAfter = res.headers.get('retry-after')
        throw new ProviderUnavailableError(
          `persian-calendar.com محدودیت نرخ درخواست را اعمال کرد (HTTP ${res.status}${retryAfter ? `، Retry-After: ${retryAfter}s` : ''})`,
          'RATE_LIMITED',
        )
      }
      if (!res.ok) {
        if (res.status >= 500) {
          // v1.9.2 retry fix: 5xx is TRANSIENT (server-side trouble) — throw a
          // RETRYABLE error (a plain Error, NOT ProviderUnavailableError) so
          // the loop below gives it exactly one more attempt. The comment on
          // RETRIES promised this since v1.9.0; the previous code folded 5xx
          // into ProviderUnavailableError and never retried it.
          throw new Http5xxError(res.status)
        }
        // 4xx-class answers are deterministic (bad request/auth/not found) —
        // a retry cannot change the answer: fail fast, no retry.
        throw new ProviderUnavailableError(
          `persian-calendar.com پاسخ HTTP ${res.status} داد`,
          `HTTP_${res.status}`,
        )
      }
      return (await res.json()) as unknown
    } catch (err) {
      lastErr = err
      // 4xx-class answers and rate limits are deterministic — do not retry.
      if (err instanceof ProviderUnavailableError) throw err
      if (attempt === RETRIES) break
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
    } finally {
      clearTimeout(timer)
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr)
  const aborted = lastErr instanceof Error && lastErr.name === 'AbortError'
  if (lastErr instanceof Http5xxError) {
    // the one allowed 5xx retry happened and the server is still failing —
    // report the HTTP status (the provider's own server error), not "network".
    throw new ProviderUnavailableError(
      `persian-calendar.com پاسخ HTTP ${lastErr.status} داد (پس از یک تلاش مجدد)`,
      `HTTP_${lastErr.status}`,
    )
  }
  throw new ProviderUnavailableError(
    `ارتباط با persian-calendar.com برقرار نشد (${aborted ? 'پایان مهلت انتظار' : msg})`,
    aborted ? 'TIMEOUT' : 'NETWORK',
  )
}

/** internal retryable marker for transient 5xx answers (never escapes this module) */
class Http5xxError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
    this.name = 'Http5xxError'
  }
}

interface RawEvent {
  slug?: unknown
  title_fa?: unknown
  category?: unknown
  is_holiday?: unknown
}

interface RawDay {
  year_sh?: unknown
  month_sh?: unknown
  day_sh?: unknown
  date_gregorian?: unknown
  estimate?: unknown
  events?: unknown
  slug?: unknown
  title_fa?: unknown
  category?: unknown
  is_holiday?: unknown
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function int(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v)) return v
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim())
  return null
}

/**
 * Validate + normalize one raw day/event. Jalali components are converted
 * with the app's OWN validator (tryJalaliToMarker) — a provider payload that
 * names an impossible date is recorded as an anomaly and skipped, never
 * silently coerced.
 */
function toEvent(
  raw: RawDay,
  ev: RawEvent,
  jYear: number,
  wantHoliday: boolean,
  anomalies: string[],
): ProviderEvent | null {
  const y = int(raw.year_sh)
  const m = int(raw.month_sh)
  const d = int(raw.day_sh)
  const title = str(ev.title_fa) ?? str(raw.title_fa)
  const slug = str(ev.slug) ?? str(raw.slug)
  if (y === null || m === null || d === null) {
    anomalies.push(`تاریخ ناقص رد شد: ${JSON.stringify({ y, m, d })}`)
    return null
  }
  if (y !== jYear) {
    anomalies.push(`رویداد خارج از سال درخواستی رد شد (${y} ≠ ${jYear})`)
    return null
  }
  const marker = tryJalaliToMarker(y, m, d)
  if (!marker) {
    anomalies.push(`تاریخ نامعتبر تقویمی رد شد: ${y}/${m}/${d}`)
    return null
  }
  if (!title) {
    anomalies.push(`رویداد بدون عنوان رد شد: ${y}/${m}/${d}`)
    return null
  }
  const isHoliday = ev.is_holiday === true || raw.is_holiday === true
  if (wantHoliday && !isHoliday) return null
  if (!wantHoliday && isHoliday) return null // holidays come from the year endpoint only
  return {
    date: marker,
    jYear: y,
    title,
    isHoliday,
    category: normalizeCategory(str(ev.category) ?? str(raw.category)),
    sourceKey: slug ?? `${y}-${m}-${d}-${title}`,
    estimate: raw.estimate === true,
  }
}

export const persianCalendarProvider: CalendarProvider = {
  id: 'persian-calendar-com',
  label: 'Persian-Calendar.com (تقویم ایرانی)',
  homepage: 'https://www.persian-calendar.com',

  async fetchYear(jYear: number): Promise<ProviderYearPayload> {
    const payload = (await apiGet(`/holidays?year=${jYear}`)) as { year?: unknown; data?: unknown }
    // CRITICAL: the API falls back to the CURRENT year for years it does not
    // serve, still with HTTP 200 — validate the echoed year (observed live).
    const echoed = int(payload?.year)
    if (echoed !== jYear) {
      throw new ProviderUnavailableError(
        `دادهٔ سال ${jYear} هنوز در منبع موجود نیست (پاسخ: سال ${echoed ?? 'نامشخص'})`,
        'YEAR_MISMATCH',
      )
    }
    const anomalies: string[] = []
    const events: ProviderEvent[] = []
    const days = Array.isArray(payload?.data) ? (payload.data as RawDay[]) : []
    for (const day of days) {
      const dayEvents = Array.isArray(day.events) ? (day.events as RawEvent[]) : []
      if (!dayEvents.length) {
        anomalies.push(`روز تعطیل بدون رویداد رد شد: ${int(day.month_sh)}/${int(day.day_sh)}`)
        continue
      }
      for (const ev of dayEvents) {
        const e = toEvent(day, ev, jYear, true, anomalies)
        if (e) events.push(e)
      }
    }
    return { jYear, events, anomalies }
  },

  async fetchMonthOccasions(jYear: number, jMonth: number): Promise<ProviderMonthPayload | null> {
    const payload = (await apiGet(
      `/events?year=${jYear}&month_sh=${jMonth}`,
    )) as { year?: unknown; data?: unknown }
    const echoed = int(payload?.year)
    if (echoed !== jYear) {
      throw new ProviderUnavailableError(
        `دادهٔ مناسبت‌های سال ${jYear} هنوز در منبع موجود نیست (پاسخ: سال ${echoed ?? 'نامشخص'})`,
        'YEAR_MISMATCH',
      )
    }
    const anomalies: string[] = []
    const events: ProviderEvent[] = []
    const days = Array.isArray(payload?.data) ? (payload.data as RawDay[]) : []
    for (const day of days) {
      // v1.9.1: a day of ANOTHER month inside this month's answer would break
      // the partial-sync guarantee (a failed month must stay untouched) —
      // out-of-month events are recorded as anomalies and skipped, never kept.
      if (int(day.month_sh) !== jMonth) {
        anomalies.push(`رویداد خارج از ماه درخواستی رد شد (${int(day.month_sh)} ≠ ${jMonth})`)
        continue
      }
      // the events endpoint returns FLAT day objects (no nested events[])
      const e = toEvent(day, day, jYear, false, anomalies)
      if (e) events.push(e)
    }
    return { jYear, jMonth, events, anomalies }
  },
}
