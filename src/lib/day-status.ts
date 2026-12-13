/**
 * v1.10.0 (§5) — UNIFIED DAY-STATUS (وضعیت روز).
 * =====================================================================
 * The ONE place that maps a DailyAttendance row to its display status —
 * used by the UI badges, the ترددها/کارکرد tables, the filters, the reports,
 * the Excel export and the print view (the v1.9.3 UI had a local copy in
 * components/app/types.ts and the exports mapped nothing at all).
 *
 * Priority order (the task's unified multi-state rule):
 *   تعطیل رسمی/شرکتی > جمعه > تعطیلی شخصی > غیبت > مرخصی (استعلاجی/استحقاقی)
 *   > مأموریت > تأخیر > تعجیل > عادی > ناقص > در انتظار
 * «نیازمند بازبینی» is an OVERLAY flag (reviewStatus=NEEDED) that never
 * replaces the base state — it colors the badge and drives its own filter.
 */

export type DayDisplayStatus =
  | 'NORMAL' // روز عادی (حاضر بدون تأخیر/تعجیل)
  | 'LATE' // تأخیر
  | 'EARLY' // تعجیل
  | 'BOTH_LATE_EARLY' // تأخیر + تعجیل
  | 'ABSENT' // غیبت
  | 'HOLIDAY' // تعطیل رسمی/شرکتی
  | 'FRIDAY' // جمعه (تعطیل هفتگی)
  | 'OFF' // تعطیلی شخصی
  | 'LEAVE_ANNUAL' // مرخصی استحقاقی
  | 'LEAVE_SICK' // مرخصی استعلاجی
  | 'MISSION' // مأموریت
  | 'INCOMPLETE' // ناقص
  | 'PENDING' // در انتظار
  | 'REVIEW' // نیازمند بازبینی (overlay)

export interface DayStatusInput {
  status: string
  lateMinutes?: number | null
  earlyLeaveMinutes?: number | null
  leaveTypeSick?: boolean | null
  /** v1.10.0 (§4): synthesized Fridays (no DB row) pass fridayOnly=true */
  fridayOnly?: boolean
}

export interface DayStatusMeta {
  key: DayDisplayStatus
  fa: string
  /** hex fill for Excel/print (light tints readable with dark text) */
  fill: string
  /** hex text color */
  text: string
  priority: number
}

export const DAY_DISPLAY_FA: Record<DayDisplayStatus, string> = {
  NORMAL: 'روز عادی',
  LATE: 'تأخیر',
  EARLY: 'تعجیل',
  BOTH_LATE_EARLY: 'تأخیر + تعجیل',
  ABSENT: 'غیبت',
  HOLIDAY: 'تعطیل',
  FRIDAY: 'جمعه (تعطیل هفتگی)',
  OFF: 'تعطیلی',
  LEAVE_ANNUAL: 'مرخصی استحقاقی',
  LEAVE_SICK: 'مرخصی استعلاجی',
  MISSION: 'مأموریت',
  INCOMPLETE: 'ناقص',
  PENDING: 'در انتظار',
  REVIEW: 'نیازمند بازبینی',
}

export const DAY_DISPLAY_FILL: Record<DayDisplayStatus, string> = {
  NORMAL: 'FFE8F5EC', // emerald tint
  LATE: 'FFFFE8D6', // orange tint
  EARLY: 'FFFFF8DC', // yellow tint
  BOTH_LATE_EARLY: 'FFFFDFB8', // orange-yellow tint
  ABSENT: 'FFFDE5E5', // red tint
  HOLIDAY: 'FFF0E4F5', // purple tint
  FRIDAY: 'FFE3E7EE', // slate tint (distinct from official holidays)
  OFF: 'FFECECEC', // gray tint
  LEAVE_ANNUAL: 'FFFFF0D9', // amber tint
  LEAVE_SICK: 'FFFCE1E4', // rose tint
  MISSION: 'FFD9F2F5', // cyan tint
  INCOMPLETE: 'FFFFD9C2', // deep orange tint
  PENDING: 'FFF0F0F4', // slate tint
  REVIEW: 'FFF9DFF5', // fuchsia tint
}

export const DAY_DISPLAY_TEXT: Record<DayDisplayStatus, string> = {
  NORMAL: 'FF166534',
  LATE: 'FF9A3412',
  EARLY: 'FF854D0E',
  BOTH_LATE_EARLY: 'FF9A3412',
  ABSENT: 'FF991B1B',
  HOLIDAY: 'FF6B21A8',
  FRIDAY: 'FF475569',
  OFF: 'FF525252',
  LEAVE_ANNUAL: 'FFB45309',
  LEAVE_SICK: 'FFBE123C',
  MISSION: 'FF0E7490',
  INCOMPLETE: 'FF9A3412',
  PENDING: 'FF475569',
  REVIEW: 'FF86198F',
}

/** Priority (lower = more specific = wins): the unified multi-state order. */
export const DAY_DISPLAY_PRIORITY: Record<DayDisplayStatus, number> = {
  HOLIDAY: 0,
  FRIDAY: 1,
  OFF: 2,
  ABSENT: 3,
  LEAVE_SICK: 4,
  LEAVE_ANNUAL: 5,
  MISSION: 6,
  BOTH_LATE_EARLY: 7,
  LATE: 8,
  EARLY: 9,
  NORMAL: 10,
  INCOMPLETE: 11,
  PENDING: 12,
  REVIEW: 13, // overlay — handled separately
}

/** The canonical mapping (same semantics as the v1.9.3 UI, extended with
 *  Fridays + the both-late-and-early state). */
export function dayDisplayStatus(r: DayStatusInput): DayDisplayStatus {
  if (r.fridayOnly) return 'FRIDAY'
  if (r.status === 'LEAVE') return r.leaveTypeSick ? 'LEAVE_SICK' : 'LEAVE_ANNUAL'
  if (r.status === 'MISSION') return 'MISSION'
  if (r.status === 'HOLIDAY') return 'HOLIDAY'
  if (r.status === 'OFF') return 'OFF'
  if (r.status === 'ABSENT') return 'ABSENT'
  if (r.status === 'INCOMPLETE') return 'INCOMPLETE'
  if (r.status === 'PENDING') return 'PENDING'
  const late = (r.lateMinutes ?? 0) > 0
  const early = (r.earlyLeaveMinutes ?? 0) > 0
  if (late && early) return 'BOTH_LATE_EARLY'
  if (late) return 'LATE'
  if (early) return 'EARLY'
  return 'NORMAL'
}

export function dayDisplayMeta(r: DayStatusInput): DayStatusMeta {
  const key = dayDisplayStatus(r)
  return { key, fa: DAY_DISPLAY_FA[key], fill: DAY_DISPLAY_FILL[key], text: DAY_DISPLAY_TEXT[key], priority: DAY_DISPLAY_PRIORITY[key] }
}

/** Engine-status Persian labels (raw DailyAttendance.status values — the
 *  Excel/print columns never print an English enum again). */
export const ENGINE_STATUS_FA: Record<string, string> = {
  PRESENT: 'حاضر',
  ABSENT: 'غایب',
  LEAVE: 'مرخصی',
  HOLIDAY: 'تعطیل رسمی',
  OFF: 'تعطیلی',
  INCOMPLETE: 'ناقص',
  PENDING: 'در انتظار',
  MISSION: 'مأموریت',
}

/** Raw punch direction labels. */
export const DIRECTION_FA: Record<string, string> = {
  IN: 'ورود',
  OUT: 'خروج',
  AUTO: 'نامشخص',
}

/** The status legend shown INSIDE exported files + the print view: every
 *  state the file can contain, with its exact cell color — the file is
 *  self-describing even when printed without the app. */
export function statusLegendRows(): Array<{ fa: string; fill: string; text: string }> {
  const order: DayDisplayStatus[] = ['HOLIDAY', 'FRIDAY', 'OFF', 'ABSENT', 'LEAVE_SICK', 'LEAVE_ANNUAL', 'MISSION', 'BOTH_LATE_EARLY', 'LATE', 'EARLY', 'NORMAL', 'INCOMPLETE', 'PENDING', 'REVIEW']
  return order.map((k) => ({ fa: DAY_DISPLAY_FA[k], fill: DAY_DISPLAY_FILL[k], text: DAY_DISPLAY_TEXT[k] }))
}
