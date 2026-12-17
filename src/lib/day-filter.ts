/**
 * v1.10.3 (§2) — SERVER-SIDE attendance day filters: grouped multi-select
 * with OR-within-group / AND-between-groups semantics.
 * =====================================================================
 * The ترددها tab's status filters (حاضر/غایب/مرخصی/مأموریت/تعطیل/تأخیر/
 * تعجیل/بازبینی/اضافه‌کاری…) become ONE filter POPOVER of checkboxes,
 * grouped semantically. This module owns the PURE part (parse + translate
 * to a Prisma `where` fragment) so the suite can prove every combination
 * against the real DB without HTTP.
 *
 * Semantics (the mission's exact rule):
 *   * selections WITHIN one group OR-combine,
 *   * DIFFERENT groups AND-combine,
 *   * e.g. «دارای تأخیر» + «نیازمند بازبینی» (same group) → either,
 *     plus «دارای اضافه‌کاری» (other group) → BOTH conditions.
 *
 * Over-time basis (§2.4): the filter uses the ENGINE's final computed value
 * (`overtimeMinutes > 0`), never "left after shift end" — thresholds, shift
 * rules and all engine policies are already inside that number. No parallel
 * or contradictory overtime logic is invented here.
 *
 * Kept working: the legacy single-value params (status/late/early/anyFlag/
 * review) still parse — the API accepts BOTH shapes; when the new grouped
 * param is present it wins. Scope enforcement happens in the ROUTE (this
 * module only builds the filter fragment).
 */

/** A semantic group of day-filter options (checkboxes in one section). */
export interface DayFilterGroupDef {
  key: 'status' | 'flags' | 'overtime' | 'review'
  titleFa: string
  options: Array<{ value: string; labelFa: string; hintFa?: string }>
}

/**
 * The canonical option registry (single source for UI + API + tests).
 * `status` — the day's base engine/display state (single-select legacy
 *            values map into this group as one-element selections).
 * `flags`  — late / early / both-present / no-late / no-early overlays.
 * `overtime`— §2.4: computed overtimeMinutes > 0 / == 0.
 * `review` — the manager-review overlay.
 */
export const DAY_FILTER_GROUPS: DayFilterGroupDef[] = [
  {
    key: 'status',
    titleFa: 'وضعیت روز',
    options: [
      { value: 'PRESENT', labelFa: 'حاضر' },
      { value: 'ABSENT', labelFa: 'غایب' },
      { value: 'LEAVE', labelFa: 'مرخصی' },
      { value: 'MISSION', labelFa: 'مأموریت' },
      { value: 'HOLIDAY', labelFa: 'تعطیل' },
      { value: 'OFF', labelFa: 'تعطیلی شخصی' },
      { value: 'INCOMPLETE', labelFa: 'ناقص' },
      { value: 'PENDING', labelFa: 'در انتظار' },
    ],
  },
  {
    key: 'flags',
    titleFa: 'تأخیر و تعجیل',
    options: [
      { value: 'LATE', labelFa: 'دارای تأخیر' },
      { value: 'NO_LATE', labelFa: 'بدون تأخیر' },
      { value: 'EARLY', labelFa: 'دارای تعجیل' },
      { value: 'NO_EARLY', labelFa: 'بدون تعجیل' },
    ],
  },
  {
    key: 'overtime',
    titleFa: 'اضافه‌کاری',
    options: [
      // §2.4: the ENGINE's final computed value is the criterion — merely
      // leaving after shift end is NOT overtime; activation threshold and
      // shift rules are already inside overtimeMinutes.
      { value: 'OT', labelFa: 'دارای اضافه‌کاری', hintFa: 'بر اساس مقدار نهایی محاسبه‌شدهٔ موتور' },
      { value: 'NO_OT', labelFa: 'بدون اضافه‌کاری', hintFa: 'اضافه‌کاری محاسبه‌شده = صفر' },
    ],
  },
  {
    key: 'review',
    titleFa: 'بازبینی',
    options: [
      { value: 'REVIEW_NEEDED', labelFa: 'نیازمند بازبینی' },
      { value: 'REVIEW_RESOLVED', labelFa: 'بازبینی‌شده' },
    ],
  },
]

/** All valid option values, grouped — used for validation. */
export const DAY_FILTER_OPTIONS: Record<string, Set<string>> = Object.fromEntries(
  DAY_FILTER_GROUPS.map((g) => [g.key, new Set(g.options.map((o) => o.value))]),
)

export interface DayFilterSelection {
  status: string[]
  flags: string[]
  overtime: string[]
  review: string[]
}

export const EMPTY_DAY_FILTER: DayFilterSelection = { status: [], flags: [], overtime: [], review: [] }

function isNonEmptyStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x.trim().length > 0)
}

/**
 * Parse the API payload. Accepts BOTH:
 *   { status: [...], flags: [...], overtime: [...], review: [...] }  (new grouped)
 *   { status: 'ABSENT', late: '1', early: '0', anyFlag: '1', review: '1' } (legacy)
 * Unknown values are REJECTED (400) — never silently ignored: a typo'd filter
 * must not look like "no filter" (query safety, mission §2.3).
 */
export function parseDayFilter(b: Record<string, unknown>): { sel: DayFilterSelection; error?: string } {
  const sel: DayFilterSelection = { status: [], flags: [], overtime: [], review: [] }
  const hasGrouped =
    b.statusFilter !== undefined || b.flagFilter !== undefined || b.overtimeFilter !== undefined || b.reviewFilter !== undefined

  if (hasGrouped) {
    for (const [param, group] of [
      ['statusFilter', 'status'],
      ['flagFilter', 'flags'],
      ['overtimeFilter', 'overtime'],
      ['reviewFilter', 'review'],
    ] as const) {
      const raw = b[param]
      if (raw === undefined || raw === null) continue
      // accept BOTH a repeated-param string[] AND a single string (a lone
      // ?flagFilter=LATE arrives as one string — normalize, never reject)
      const arr = Array.isArray(raw) ? raw : [raw]
      if (!isNonEmptyStringArray(arr)) return { sel: EMPTY_DAY_FILTER, error: 'فیلتر وضعیت نامعتبر است' }
      const valid = DAY_FILTER_OPTIONS[group]
      for (const v of arr) {
        if (!valid.has(v)) return { sel: EMPTY_DAY_FILTER, error: `مقدار فیلتر نامعتبر: ${v}` }
      }
      sel[group] = [...new Set(arr)]
    }
    return { sel }
  }

  // legacy single params — folded into the grouped selection
  const status = typeof b.status === 'string' && b.status ? b.status : ''
  if (status) {
    if (!DAY_FILTER_OPTIONS.status.has(status)) return { sel: EMPTY_DAY_FILTER, error: `مقدار وضعیت نامعتبر: ${status}` }
    sel.status = [status]
  }
  const late = typeof b.late === 'string' ? b.late : ''
  const early = typeof b.early === 'string' ? b.early : ''
  const anyFlag = typeof b.anyFlag === 'string' ? b.anyFlag : ''
  if (late === '1') sel.flags.push('LATE')
  if (late === '0') sel.flags.push('NO_LATE')
  if (early === '1') sel.flags.push('EARLY')
  if (early === '0') sel.flags.push('NO_EARLY')
  if (anyFlag === '1') sel.flags.push('LATE', 'EARLY')
  const review = typeof b.review === 'string' ? b.review : ''
  if (review === '1') sel.review.push('REVIEW_NEEDED')
  return { sel }
}

/**
 * Translate the selection to a Prisma `where` fragment (AND of per-group OR
 * conditions). Every group with ≥1 selection contributes exactly one
 * condition; groups with no selection contribute nothing. Returns `undefined`
 * for the empty selection (no filtering).
 */
export function dayFilterWhere(sel: DayFilterSelection): Record<string, unknown> | undefined {
  const andParts: Array<Record<string, unknown>> = []

  if (sel.status.length) {
    // OR within the status group. LEAVE/MISSION map to engine status values;
    // display-level separation (sick vs annual) stays a display concern —
    // the engine status is the stored truth this filter runs on.
    andParts.push({ OR: sel.status.map((s) => ({ status: s })) })
  }

  if (sel.flags.length) {
    // OR within the flags group (e.g. «دارای تأخیر» OR «نیازمند بازبینی»…
    // wait — review is its own group; flags OR = late/early variants).
    andParts.push({
      OR: sel.flags.map((f) => {
        if (f === 'LATE') return { lateMinutes: { gt: 0 } }
        if (f === 'NO_LATE') return { lateMinutes: 0 }
        if (f === 'EARLY') return { earlyLeaveMinutes: { gt: 0 } }
        return { earlyLeaveMinutes: 0 } // NO_EARLY
      }),
    })
  }

  if (sel.overtime.length) {
    // §2.4 — the FINAL computed value only. A day rows' overtimeMinutes is
    // what the engine produced (threshold + shift rules included); the filter
    // never re-derives overtime from raw punch times.
    andParts.push({
      OR: sel.overtime.map((o) => (o === 'OT' ? { overtimeMinutes: { gt: 0 } } : { overtimeMinutes: 0 })),
    })
  }

  if (sel.review.length) {
    andParts.push({ OR: sel.review.map((r) => ({ reviewStatus: r === 'REVIEW_NEEDED' ? 'NEEDED' : 'RESOLVED' })) })
  }

  if (!andParts.length) return undefined
  return andParts.length === 1 ? andParts[0] : { AND: andParts }
}
