'use client'

/**
 * v1.9.0 — shared CLIENT calendar helpers.
 * Reads the LOCAL database through /api/calendar (no external calls from the
 * browser — offline-safe) and renders compact, non-cluttering badges for a
 * day: official holiday, company holiday and occasions (all of them, via
 * tooltip).
 */

import { useEffect, useState } from 'react'
import { api } from './types'
import { faDigits } from './jalali-ui'
import { Badge } from '@/components/ui/badge'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

export interface CalDayInfo {
  date: string
  isFriday: boolean
  holiday?: { id: string; title: string; type: 'OFFICIAL' | 'COMPANY'; category: string | null; origin: string; source: string | null; estimate: boolean }
  occasions: Array<{ id: string; title: string; category: string; origin: string }>
}

export type CalendarMap = Map<string, CalDayInfo>

const CATEGORY_FA: Record<string, string> = {
  NATIONAL: 'ملی',
  RELIGIOUS: 'مذهبی',
  CULTURAL: 'فرهنگی',
  INTERNATIONAL: 'بین‌المللی',
  COMPANY: 'شرکتی',
}

export function categoryFa(c: string | null | undefined): string {
  if (!c) return 'مناسبت'
  return CATEGORY_FA[c] ?? c
}

/**
 * Fetch the merged calendar of [from..to] (YYYY-MM-DD day keys, Tehran-day
 * semantics). Returns null while loading / on error — callers render nothing
 * (the tables stay perfectly usable without calendar decoration).
 */
export function useCalendar(from: string | null, to: string | null): CalendarMap | null {
  const [map, setMap] = useState<CalendarMap | null>(null)
  useEffect(() => {
    if (!from || !to) return
    let alive = true
    api<{ days: CalDayInfo[] }>(`/api/calendar?from=${from}&to=${to}`)
      .then((r) => {
        if (!alive) return
        setMap(new Map(r.days.map((d) => [d.date, d])))
      })
      .catch(() => {
        if (alive) setMap(null) // offline/unknown → tables stay clean
      })
    return () => {
      alive = false
    }
  }, [from, to])
  return map
}

/** Compact, non-cluttering day decoration for dense tables. */
export function CalendarDayBadge({ dayKey, cal }: { dayKey: string; cal: CalendarMap | null }) {
  const info = cal?.get(dayKey)
  if (!info) return null
  const holiday = info.holiday
  const occasions = info.occasions
  if (!holiday && !occasions.length) return null

  const tooltipLines: string[] = []
  if (holiday) {
    tooltipLines.push(
      holiday.type === 'COMPANY'
        ? `تعطیلی اختصاصی شرکت: ${holiday.title}`
        : `تعطیل رسمی: ${holiday.title}${holiday.estimate ? ' (تاریخ قمری تخمینی)' : ''}`,
    )
  }
  for (const o of occasions) tooltipLines.push(`${categoryFa(o.category)}: ${o.title}`)

  const main = holiday
    ? {
        label: holiday.type === 'COMPANY' ? 'تعطیلی شرکت' : holiday.title,
        cls:
          holiday.type === 'COMPANY'
            ? 'bg-sky-100 text-sky-800 dark:bg-sky-900 dark:text-sky-200'
            : 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200',
      }
    : {
        label: occasions[0].title,
        cls: 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
      }
  const extra = !holiday && occasions.length > 1 ? ` +${faDigits(occasions.length - 1)}` : ''

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className={`mt-1 inline-block max-w-[13rem] truncate rounded-full px-2 py-0.5 text-[10px] leading-4 ${main.cls}`}
          >
            {main.label}
            {extra}
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-72 text-right text-xs" dir="rtl">
          <div className="space-y-1">
            {tooltipLines.map((l, i) => (
              <div key={i} className={i === 0 && holiday ? 'font-medium' : ''}>{l}</div>
            ))}
            {info.isFriday && !holiday && <div className="text-muted-foreground">جمعه (تعطیل هفتگی)</div>}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/** A month-level summary strip (used by reports): holidays + notable days. */
export function MonthCalendarStrip({ cal, days }: { cal: CalendarMap | null; days: string[] }) {
  if (!cal) return null
  const holidayDays = days
    .map((k) => cal.get(k))
    .filter((d) => d && d.holiday)
    .map((d) => d as CalDayInfo & { holiday: NonNullable<CalDayInfo['holiday']> })
  const occasionCount = days.reduce((a, k) => a + (cal.get(k)?.occasions.length ?? 0), 0)
  if (!holidayDays.length && !occasionCount) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
      {holidayDays.map((d) => (
        <Badge
          key={d.date}
          variant="secondary"
          className={
            d.holiday.type === 'COMPANY'
              ? 'bg-sky-100 text-sky-800 dark:bg-sky-900 dark:text-sky-200'
              : 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200'
          }
        >
          {d.holiday.title}
        </Badge>
      ))}
      {occasionCount > 0 && (
        <Badge variant="secondary" className="bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          {faDigits(occasionCount)} مناسبت غیرتعطیلی
        </Badge>
      )}
    </div>
  )
}
