'use client'

/**
 * v1.10.3 (§2) — the GROUPED day-filter popover of the ترددها tab.
 * =====================================================================
 * One dropdown of CHECKBOXES, grouped semantically (وضعیت روز / تأخیر و
 * تعجیل / اضافه‌کاری / بازبینی). Semantics — exactly the mission's rule:
 *   * selections WITHIN a group OR-combine,
 *   * DIFFERENT groups AND-combine,
 *   * «پاک‌کردن فیلترها» clears every selection,
 *   * the selection rides in component state and is sent to the API as
 *     statusFilter/flagFilter/overtimeFilter/reviewFilter arrays — the
 *     SERVER filters the whole dataset (§2.3); the client never filters
 *     the current page by itself, and the selection survives page changes
 *     (it lives in the parent's state, not in the table).
 *
 * The option registry is the SHARED src/lib/day-filter.ts (UI and API can
 * never drift — the same values the checkboxes send are the ones the route
 * validates).
 */

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/ui/badge'
import { Filter, X } from 'lucide-react'
import { DAY_FILTER_GROUPS, type DayFilterSelection, EMPTY_DAY_FILTER } from '@/lib/day-filter'
import { faDigits } from './jalali-ui'

export function DayFilterPopover({
  value,
  onChange,
}: {
  value: DayFilterSelection
  onChange: (v: DayFilterSelection) => void
}) {
  const countOf = (sel: DayFilterSelection) =>
    sel.status.length + sel.flags.length + sel.overtime.length + sel.review.length
  const total = countOf(value)

  const toggle = (group: keyof DayFilterSelection, option: string) => {
    const cur = value[group]
    const next = cur.includes(option) ? cur.filter((v) => v !== option) : [...cur, option]
    onChange({ ...value, [group]: next })
  }

  const groupLabel = (g: (typeof DAY_FILTER_GROUPS)[number]): string | null => {
    const sel = value[g.key]
    if (!sel.length) return null
    const labels = g.options.filter((o) => sel.includes(o.value)).map((o) => o.labelFa)
    return labels.join(' یا ')
  }

  return (
    <div className="flex items-center gap-1.5">
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" className="gap-1.5 h-8">
            <Filter className="h-3.5 w-3.5" />
            فیلتر وضعیت
            {total > 0 && <Badge variant="secondary" className="ml-1 px-1.5 py-0 text-[10px] h-4">{faDigits(total)}</Badge>}
          </Button>
        </PopoverTrigger>
        <PopoverContent dir="rtl" align="start" className="w-80 p-0">
          <div className="max-h-[60vh] overflow-auto">
            {DAY_FILTER_GROUPS.map((g) => (
              <div key={g.key} className="border-b last:border-b-0 p-3">
                <div className="text-xs font-medium text-muted-foreground mb-2">{g.titleFa}</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {g.options.map((o) => (
                    <label
                      key={o.value}
                      className="flex items-start gap-1.5 rounded-md px-2 py-1.5 hover:bg-accent cursor-pointer text-xs"
                      title={o.hintFa}
                    >
                      <Checkbox
                        checked={value[g.key].includes(o.value)}
                        onCheckedChange={() => toggle(g.key, o.value)}
                        className="mt-0.5"
                        aria-label={o.labelFa}
                      />
                      <span className="leading-4">{o.labelFa}</span>
                    </label>
                  ))}
                </div>
                {/* the OR hint under each group with a live selection */}
                {value[g.key].length > 1 && (
                  <div className="text-[10px] text-muted-foreground mt-1.5 pr-1">
                    ترکیب داخل این گروه: «یا» — {groupLabel(g)}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between border-t p-2">
            <div className="text-[10px] text-muted-foreground leading-4 px-1">
              انتخاب‌های هر گروه با «یا» و گروه‌های مختلف با «و» ترکیب می‌شوند.
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-[11px] gap-1"
              disabled={total === 0}
              onClick={() => onChange({ ...EMPTY_DAY_FILTER })}
            >
              <X className="h-3 w-3" /> پاک‌کردن همه
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      {/* the active chips OUTSIDE the popover — always visible, removable one by one */}
      {total > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {DAY_FILTER_GROUPS.map((g) =>
            value[g.key].map((v) => {
              const opt = g.options.find((o) => o.value === v)
              return (
                <Badge key={`${g.key}-${v}`} variant="secondary" className="gap-1 px-1.5 text-[10px]">
                  {opt?.labelFa ?? v}
                  <button
                    type="button"
                    aria-label={`حذف فیلتر ${opt?.labelFa ?? v}`}
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => toggle(g.key, v)}
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </Badge>
              )
            }),
          )}
        </div>
      )}
    </div>
  )
}
