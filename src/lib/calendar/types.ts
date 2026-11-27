/**
 * v1.9.0 (Persian calendar phase) — calendar provider contracts.
 * ==============================================================
 * Server-side ONLY (API routes + scheduler). The browser never talks to a
 * calendar source directly — it reads the local database through
 * /api/calendar, so the app keeps working with no internet at all.
 *
 * A provider is SWAPPABLE BY DESIGN: a new source only implements
 * `CalendarProvider` and registers itself — sync, storage, change detection,
 * the settings UI and the engine stay untouched. Selection lives in the
 * `calendar_provider` Setting row.
 */

import type { DayMarker } from '../time'

/** One normalized calendar event delivered by a provider for one Jalali year. */
export interface ProviderEvent {
  /** UTC-midnight day marker — converted and VALIDATED via tryJalaliToMarker. */
  date: DayMarker
  /** Jalali year of the event (verified to equal the requested year). */
  jYear: number
  /** Persian title. */
  title: string
  /** true ⇒ this event makes the day an official holiday. */
  isHoliday: boolean
  /** Provider category, normalized to NATIONAL | RELIGIOUS | CULTURAL | INTERNATIONAL when known. */
  category: string
  /** Provider's stable event key (slug) — idempotent upserts + change detection. */
  sourceKey: string
  /** Provider flagged the (lunar) date as an astronomical estimate. */
  estimate: boolean
}

/** A provider's answer for one Jalali year (holidays) or one month (occasions). */
export interface ProviderYearPayload {
  jYear: number
  events: ProviderEvent[]
  /** Data-quality anomalies found while normalizing (never fatal). */
  anomalies: string[]
}

export interface ProviderMonthPayload {
  jYear: number
  jMonth: number
  events: ProviderEvent[]
  anomalies: string[]
}

export interface CalendarProvider {
  /** Stable machine id stored in Holiday.source / settings. */
  id: string
  /** Human label for the settings view. */
  label: string
  /** Public home page (shown in settings for transparency). */
  homepage: string
  /**
   * Official holidays + holiday-grade events of one Jalali year.
   * MUST return events with isHoliday=true only.
   */
  fetchYear(jYear: number): Promise<ProviderYearPayload>
  /**
   * Non-holiday occasions of one Jalali month (مناسبت‌ها). Optional — a
   * provider without occasion data returns null (the sync records that
   * honestly instead of fabricating emptiness).
   */
  fetchMonthOccasions?(jYear: number, jMonth: number): Promise<ProviderMonthPayload | null>
}

const CATEGORY_MAP: Record<string, string> = {
  national: 'NATIONAL',
  religious: 'RELIGIOUS',
  cultural: 'CULTURAL',
  global: 'INTERNATIONAL',
  international: 'INTERNATIONAL',
  countries: 'INTERNATIONAL',
  fun: 'CULTURAL',
}

/** Normalize a provider category to the app vocabulary (unknown kept verbatim). */
export function normalizeCategory(raw: string | null | undefined): string {
  if (!raw) return 'NATIONAL'
  const mapped = CATEGORY_MAP[raw.toLowerCase()]
  return mapped ?? raw.toUpperCase()
}

/** Registry — the ONLY place that knows the concrete providers. */
const providers = new Map<string, CalendarProvider>()

export function registerProvider(p: CalendarProvider) {
  providers.set(p.id, p)
}

export function getProvider(id: string): CalendarProvider | null {
  return providers.get(id) ?? null
}

export function listProviders(): CalendarProvider[] {
  return [...providers.values()]
}
