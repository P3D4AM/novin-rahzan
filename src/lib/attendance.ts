import { db } from '@/lib/db'
import { anomalySummary, pairPunches, type PairingPunchInput, type PairingResult } from '@/lib/pairing'
import { projectEffectiveDirections } from '@/lib/direction'
import {
  addDaysMarker,
  dayMarkerOf,
  faWeekdayOfMarker,
  markerKey,
  shiftWindowInstants,
  tehranDayWindowOfMarker,
  type ShiftCtx,
} from '@/lib/time'
import {
  attributePunchWorkday,
  attributionSummary,
  coverageWindowsByDay,
  intersectIntervals,
  mergeIntervals,
  subtractIntervals,
  totalMinutes,
  type Interval,
  type WorkdayAttribution,
} from '@/lib/workday'
import { addDays, startOfUTCDay } from '@/lib/jalali'
import {
  loadDatedDefaultShiftEntries,
  resolveDatedDefaultShiftId,
  type DatedDefaultShiftEntry,
} from '@/lib/default-shift'

export interface ShiftSegmentLite {
  startMin: number
  endMin: number
  breakMin: number
}

export interface ShiftLite {
  id: string
  name: string
  lateGraceMin: number
  earlyGraceMin: number
  overtimeEligible: boolean
  // ---- v1.9.3 (§5): tolerance RULES (threshold gates; coefficient multiplies
  // the FULL real delay/early minutes — the employer's explicit formula). ----
  lateRuleEnabled?: boolean // default true
  lateMultiplier?: number // default 1
  earlyRuleEnabled?: boolean // default true
  earlyMultiplier?: number // default 1
  // ---- v1.9.3 (§6): per-shift OT activation threshold; null/undefined =>
  // the global Setting ot_threshold_minutes (min_excess policy unchanged). ----
  overtimeThresholdMin?: number | null
  segments: ShiftSegmentLite[]
}

/** v1.9.3 (§5) — apply a tolerance RULE to a REAL delay/early minute count.
 *  Employer's formula: the tolerance ONLY decides whether the rule activates;
 *  when activated the WHOLE real amount is multiplied by the coefficient
 *  (never the excess over the tolerance); when not activated → 0; when the
 *  rule is DISABLED → the raw amount (no threshold, no factor).
 *  PURE. */
export function applyToleranceRule(
  realMinutes: number,
  toleranceMin: number,
  multiplier: number | null | undefined,
  enabled: boolean | null | undefined,
): number {
  if (!Number.isFinite(realMinutes) || realMinutes <= 0) return 0
  if (enabled === false) return Math.max(0, Math.round(realMinutes)) // rule off → raw minutes
  if (realMinutes <= Math.max(0, toleranceMin)) return 0 // within tolerance → 0
  const m = Number.isFinite(multiplier as number) && (multiplier as number) > 0 ? (multiplier as number) : 1
  return Math.max(0, Math.round(realMinutes * m))
}

/* ---------------- Phase 3 stage 6 (item 6): manual override ---------------- */

/** The recorded administrative correction of a DERIVED day row — re-applied by
 *  recalcRange on top of every recomputation (an override never silently
 *  evaporates; clearing it returns the row to computed values). */
export interface DailyOverrideJson {
  status?: string
  workedMinutes?: number
  lateMinutes?: number
  earlyLeaveMinutes?: number
  note?: string
}

/** Parse the stored manualOverride JSON defensively (a corrupt string is
 *  IGNORED, never thrown — the computed row stays valid). */
export function parseOverrideJson(s: string): DailyOverrideJson | null {
  try {
    const v = JSON.parse(s)
    if (v && typeof v === 'object') return v as DailyOverrideJson
    return null
  } catch {
    return null
  }
}

export function shiftStandardMinutes(shift: ShiftLite | null): number {
  if (!shift || !shift.segments.length) return 8 * 60
  return shift.segments.reduce((acc, s) => {
    const len = s.endMin > s.startMin ? s.endMin - s.startMin : s.endMin + 1440 - s.startMin
    return acc + len - s.breakMin
  }, 0)
}

export function shiftWindow(shift: ShiftLite | null): { start: number; end: number } | null {
  if (!shift || !shift.segments.length) return null
  const starts = shift.segments.map((s) => s.startMin)
  const ends = shift.segments.map((s) => (s.endMin > s.startMin ? s.endMin : s.endMin + 1440))
  return { start: Math.min(...starts), end: Math.max(...ends) }
}

export interface DailyComputation {
  personId: string
  date: Date
  status: string
  shiftId: string | null
  firstIn: Date | null
  lastOut: Date | null
  workedMinutes: number
  lateMinutes: number
  earlyLeaveMinutes: number
  overtimeMinutes: number
  /** Phase 2 S3 (min_excess): payable OT = min(actual, approved request minutes). */
  payableOvertimeMinutes: number
  leaveTypeId: string | null
  leaveMinutes: number
  /** Phase 2 S3 (approved_credit): approved mission time credited as valid work time. */
  missionMinutes: number
  /** v1.9.3 (§6/§7): attendance minutes inside the night window 22:00–06:00
   *  Tehran local (valid pairs only — mission credit is NOT night work). */
  nightMinutes: number
  /** v1.9.3 (§4): the day's punch set is abnormal (pairing anomalies exist —
   *  odd count, duplicates, orphans, simultaneous) and a manager review is
   *  suggested. The engine only FLAGS; it never judges the cause. */
  reviewNeeded: boolean
  /** v1.9.3 (§1.3): the pairing result this day was computed from (internal —
   *  lets callers project effective directions WITHOUT recomputing pairing;
   *  not a persisted column). */
  pairing: PairingResult
  note: string | null
}

/** A raw approved leave/mission interval (true UTC instants). */
export interface LeaveSpanInput {
  start: Date
  end: Date
  leaveTypeId: string
}

export const DEFAULT_OT_THRESHOLD_MINUTES = 30
const OT_THRESHOLD_SETTING_ID = 'ot_threshold_minutes'

/**
 * Parse the `ot_threshold_minutes` Setting value. Integer & non-negative per
 * the approved decision; anything missing/malformed/negative falls back to the
 * documented default 30 — an invalid value never silently enters calculations
 * as a wrong threshold.
 *
 * Phase 2 S3 review fix 4 — STRICT string validation: `Number(value)` coerced
 * null/''/'  ' to 0 (a legal non-negative integer!) and hijacked the threshold.
 * Only a string of digits (optionally surrounded by whitespace) is valid;
 * '0' stays the legal zero; every other shape (null, undefined, empty,
 * whitespace-only, decimal, negative, non-numeric text, non-string) → 30.
 */
export function parseOtThresholdMinutes(value: string | null | undefined): number {
  if (typeof value !== 'string') return DEFAULT_OT_THRESHOLD_MINUTES
  const raw = value.trim()
  if (!/^\d+$/.test(raw)) return DEFAULT_OT_THRESHOLD_MINUTES
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return DEFAULT_OT_THRESHOLD_MINUTES
  return n
}

/**
 * Phase 2 S3 review fix 5 — the shared POST/PUT contract for OvertimeRequest
 * `minutes`: a POSITIVE integer (number, or digit-string possibly wrapped in
 * whitespace). Returns the validated minute count, or null when the value must
 * be rejected with 400 (negative, zero, decimal, NaN, non-numeric text,
 * missing). Zero is intentionally invalid — an overtime REQUEST of 0 minutes
 * is meaningless; a request must state a positive duration.
 */
export function parsePositiveRequestMinutes(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string') {
    const raw = value.trim()
    if (!/^\d+$/.test(raw)) return null
    const n = Number(raw)
    return Number.isInteger(n) && n > 0 ? n : null
  }
  return null
}

async function readOtThresholdMinutes(): Promise<number> {
  const row = await db.setting.findUnique({ where: { id: OT_THRESHOLD_SETTING_ID } })
  return parseOtThresholdMinutes(row?.value)
}

/** Interval helpers on Date spans (half-open, instants true UTC). */
function spanToInterval(s: { start: Date; end: Date }): Interval | null {
  const a = s.start.getTime()
  const b = s.end.getTime()
  return b > a ? { start: a, end: b } : null
}

/**
 * Compute daily attendance for one person on one workday.
 * PURE — no DB, no clock reads, deterministic on its inputs.
 *
 * Phase 2 S3 policies wired in here:
 *  - workday attribution itself happens in recalcRange (src/lib/workday.ts);
 *    this function receives the punches ALREADY attributed to this workday
 *    and the workday's effective coverage intervals.
 *  - overtime_policy = min_excess: `overtimeMinutes` keeps its meaning (actual
 *    excess over standard, gated by the configurable threshold) and the NEW
 *    `payableOvertimeMinutes` = min(actual, approved OvertimeRequest minutes).
 *  - mission_policy = approved_credit: approved mission spans count as valid
 *    work time AFTER subtracting actual attendance overlap (never double);
 *    mission time is excluded from leaveMinutes; workedMinutes = attendance
 *    pairs + credited mission time (the policy's final worked value).
 */
export function computeDaily(input: {
  personId: string
  day: Date
  shift: ShiftLite | null
  punches: PairingPunchInput[]
  /** approved mission intervals (isMission LeaveType, APPROVED only) */
  missionSpans?: Array<{ start: Date; end: Date }>
  /** approved NORMAL leave intervals (mission excluded by the caller) */
  leaveSpans?: LeaveSpanInput[]
  /** effective coverage window of this workday (ms; default: its Tehran day) */
  coverageIntervals?: Interval[]
  /** summed minutes of APPROVED OvertimeRequests for this workday */
  approvedOvertimeMinutes?: number
  /** validated OT threshold (Setting ot_threshold_minutes; default 30) */
  otThresholdMinutes?: number
  /** Phase 2 S4 (provenance): how many of this workday's input punches carry
   *  PunchRecord.edited=true — surfaced as the stable note code EDITED_PUNCHES:n
   *  so a day computed from manually-corrected punches is traceable. */
  editedPunchCount?: number
  isHoliday: boolean
  isOff: boolean // explicit off assignment or weekend without shift
  now: Date
}): DailyComputation {
  const {
    personId,
    day,
    shift,
    punches,
    missionSpans = [],
    leaveSpans = [],
    coverageIntervals,
    approvedOvertimeMinutes = 0,
    otThresholdMinutes = DEFAULT_OT_THRESHOLD_MINUTES,
    editedPunchCount = 0,
    isHoliday,
    isOff,
    now,
  } = input
  // Phase 2 S2: direction-aware deterministic pairing (src/lib/pairing.ts).
  // workedMinutes counts ONLY direction-valid closed pairs; duplicate/orphan/
  // simultaneous/open punches are reported as anomalies in `note`, never
  // silently absorbed and never fabricated into pairs.
  const pairing = pairPunches(punches)
  const firstIn = pairing.firstIn
  const lastOut = pairing.lastOut
  const attendanceWorked = pairing.workedMinutes

  // coverage window of this workday (default: its Tehran calendar day)
  const dayWin = tehranDayWindowOfMarker(day)
  const coverage: Interval[] = coverageIntervals ?? [
    { start: dayWin.start.getTime(), end: dayWin.end.getTime() },
  ]

  // ---- mission credit (approved_credit): valid work time, no double count ----
  const missionUnion = mergeIntervals(
    missionSpans.map(spanToInterval).filter((x): x is Interval => x !== null),
  )
  const attendanceUnion = mergeIntervals(
    pairing.pairs.map((p) => ({ start: p.inAt.getTime(), end: p.outAt.getTime() })),
  )
  // mission minus actual attendance, clipped to this workday's coverage
  const missionCredit = intersectIntervals(subtractIntervals(missionUnion, attendanceUnion), coverage)
  const missionMinutes = totalMinutes(missionCredit)

  // ---- normal leave coverage: Tehran-day window, mission time excluded ----
  const leaveUnionRaw = mergeIntervals(
    leaveSpans.map(spanToInterval).filter((x): x is Interval => x !== null),
  )
  const leaveUnion = subtractIntervals(leaveUnionRaw, missionUnion) // a minute is never both leave and mission
  const leaveCovered = intersectIntervals(leaveUnion, coverage)
  const leaveMinutes = Math.min(totalMinutes(leaveCovered), 1440)
  // deterministic leaveTypeId (Phase 2 S3 review fix 6): only a leave that
  // ACTUALLY contributes to leaveMinutes after the mission subtraction and the
  // coverage clipping — a leave whose every covered minute was removed by an
  // overlapping mission (leaveMinutes 0) must not be referenced. Among
  // contributing leaves the latest-ending span wins (ties → later start).
  let leaveTypeId: string | null = null
  const sortedSpans = [...leaveSpans].sort((a, b) => a.end.getTime() - b.end.getTime() || a.start.getTime() - b.start.getTime())
  for (const span of sortedSpans) {
    const iv = spanToInterval(span)
    if (!iv) continue
    const share = intersectIntervals(subtractIntervals([iv], missionUnion), coverage)
    if (share.length) leaveTypeId = span.leaveTypeId
  }

  // ---- final worked: valid attendance + credited mission − leave overlap ----
  // Phase 2 S4 (leave×work overlap, D8): an approved normal-leave minute that
  // overlaps actual attendance is counted ONCE — as leave. workedMinutes
  // therefore reports attendance minutes NOT covered by approved normal
  // leave (worked + leaveMinutes are never double-exposed for one interval).
  // The real punch data itself is never faked or removed: firstIn/lastOut/
  // pairs stay exactly what the punches say. Overlapping leaves were already
  // unioned (no double count among leaves); mission and leave are disjoint.
  const leaveOverlapMinutes = totalMinutes(intersectIntervals(attendanceUnion, leaveCovered))
  const worked = Math.max(0, attendanceWorked + missionMinutes - leaveOverlapMinutes)

  // ---- late / early (Phase 2 S4: REAL shift-window instants, D13) ----
  // The ±1440 minutes-of-day wrap heuristics are GONE: both sides are true
  // UTC instants of THIS workday's shift window (shiftWindowInstants — night
  // shifts, multi-segment and Jalali month/year boundaries are exact).
  //   * a punch BEFORE the window start is simply early → late 0 (the old
  //     wrap fabricated ~11h fake lateness for a 02:30 stray on a 15:00–23:30
  //     shift);
  //   * a punch entirely BEFORE the window can never fabricate early-leave
  //     (there was no shift session to leave early — old wrap made ~21h);
  //   * graces (lateGraceMin/earlyGraceMin) keep their exact meaning.
  // Approved normal leave ATTACHED to the window start/end moves the
  // respective deadline (the audited business expectation): a leave covering
  // the shift start excuses lateness for its duration; one covering the
  // shift end excuses early departure from its start. Mid-shift leave has NO
  // documented late/early effect and keeps the current behavior (none) —
  // recorded as an open ambiguity, not invented here. A mission attached to
  // the start does NOT excuse lateness either (mission time is credited as
  // work time by its own policy — no documented late-exemption exists).
  const winI = shift ? shiftWindowInstants(day, shift) : null
  const grace = shift?.lateGraceMin ?? 10
  const earlyGrace = shift?.earlyGraceMin ?? 10

  // ---- S4 hotfix: late/early anchors come from shift-window-RELATED pairs ----
  // `pairing.pairs` may contain stray sessions unrelated to the shift window
  // (a 02:30–02:50 visit on a 15:00–23:30 shift). The previous code took the
  // late/early anchors from pairs[0]/pairs[last] unconditionally, so a stray
  // pair BEFORE the window hid the real shift entry (late collapsed to 0) and
  // a stray pair AFTER the window end hid a real early departure. A pair is
  // window-related iff its session span STRICTLY overlaps the shift window
  // [winStart, winEnd) — an IN before the window whose pair reaches into it
  // stays the anchor (genuine early arrival → late 0, never deleted); a pair
  // entirely before/after the window is a stray for late/early ONLY: its
  // worked minutes are still counted and the raw firstIn/lastOut columns and
  // anomaly notes stay exactly what the punches say. When NO pair overlaps the
  // window, the previous contract is kept verbatim (first pair's IN / open
  // session / last pair's OUT), which preserves the documented after-window
  // arrival behavior (a lone IN 23:59 → late 529) and stray-only days.
  let lateFirstIn = firstIn
  let earlyLastOut = lastOut
  if (winI && pairing.pairs.length > 0) {
    const ws = winI.startInstant.getTime()
    const we = winI.endInstant.getTime()
    const related = pairing.pairs.filter(
      (p) => p.inAt.getTime() < we && p.outAt.getTime() > ws,
    )
    if (related.length > 0) {
      // pairs are chronological by construction — the first/last of the
      // filtered subset are the earliest related IN and the latest related OUT.
      lateFirstIn = related[0].inAt
      earlyLastOut = related[related.length - 1].outAt
    }
  }

  let lateMinutes = 0
  let earlyLeaveMinutes = 0
  if (shift && winI && lateFirstIn) {
    const winStart = winI.startInstant.getTime()
    const winEnd = winI.endInstant.getTime()
    let lateDeadline = winStart
    for (const iv of leaveCovered) {
      if (iv.start <= winStart && iv.end > winStart) lateDeadline = Math.max(lateDeadline, iv.end)
    }
    // v1.9.3 (§5): REAL delay first, then the tolerance RULE — the grace
    // threshold only decides ACTIVATION; the coefficient multiplies the FULL
    // real delay (employer's explicit formula, applied identically to تعجیل).
    const lateRealMinutes = Math.max(0, Math.round((lateFirstIn.getTime() - lateDeadline) / 60000))
    lateMinutes = applyToleranceRule(lateRealMinutes, grace, shift.lateMultiplier, shift.lateRuleEnabled)
    if (earlyLastOut) {
      let earlyDeadline = winEnd
      for (const iv of leaveCovered) {
        if (iv.start < winEnd && iv.end >= winEnd) earlyDeadline = Math.min(earlyDeadline, iv.start)
      }
      if (earlyLastOut.getTime() >= winStart) {
        const earlyRealMinutes = Math.max(0, Math.round((earlyDeadline - earlyLastOut.getTime()) / 60000))
        earlyLeaveMinutes = applyToleranceRule(earlyRealMinutes, earlyGrace, shift.earlyMultiplier, shift.earlyRuleEnabled)
      }
      // else: the last punch lies entirely BEFORE the shift window — an
      // out-of-window stray; no shift session existed to leave early.
    }
  }

  // ---- v1.9.3 (§6/§7): night work minutes (22:00–06:00 Tehran local) ----
  // Only VALID pair time counts (actual attendance); mission credit is not
  // night work. The window is anchored to THIS workday's Tehran midnight so
  // night-shift minutes are exact for overnight segments.
  const dayStartMs = dayWin.start.getTime()
  const HOUR = 3600_000
  const nightWindows: Interval[] = [
    { start: dayStartMs - 2 * HOUR, end: dayStartMs + 6 * HOUR }, // 22:00 (prev day) – 06:00
    { start: dayStartMs + 22 * HOUR, end: dayStartMs + 30 * HOUR }, // 22:00 – 06:00 (+1)
  ]
  const nightMinutes = totalMinutes(intersectIntervals(attendanceUnion, nightWindows))

  // ---- overtime (min_excess) ----
  // The threshold GATES activation (it is never subtracted from the excess);
  // equality stays zero, one minute above it makes the WHOLE excess actual OT.
  // v1.9.3 (§6): the per-shift Shift.overtimeThresholdMin overrides the global
  // Setting when set (null → global fallback — same min_excess semantics).
  const standard = shiftStandardMinutes(shift)
  const otThreshold = shift?.overtimeThresholdMin ?? otThresholdMinutes
  let overtimeMinutes = 0
  if (isHoliday || isOff) {
    overtimeMinutes = worked // all valid work time on off days counts as actual OT
  } else if (shift?.overtimeEligible && worked > standard + otThreshold) {
    overtimeMinutes = worked - standard
  }
  // payable = min(actual, approved); PENDING/REJECTED contribute nothing and
  // payable never exceeds actual. Excess above approval stays visible in
  // overtimeMinutes; paying it requires explicit approval, never automatic.
  const payableOvertimeMinutes = Math.min(overtimeMinutes, Math.max(0, approvedOvertimeMinutes))

  const fullDayLeave = leaveMinutes >= 8 * 60

  let status: string
  if (fullDayLeave && !punches.length) {
    status = 'LEAVE'
  } else if (missionMinutes > 0 && !punches.length) {
    // approved mission with valid credited time and no punches → MISSION.
    // (Punch-based statuses keep precedence whenever punches exist: incomplete
    // punches are never hidden by a mission.)
    status = 'MISSION'
  } else if (isHoliday && !punches.length) {
    status = 'HOLIDAY'
  } else if (isOff && !punches.length && !shift) {
    status = 'OFF'
  } else if (!punches.length) {
    // Phase 2 S4 (D11): absence is determinable once the day's REAL
    // determination window has fully passed — the shift window END on a
    // shift day, the Tehran calendar-day end otherwise. The undocumented
    // hardcoded −6h buffer is gone; holiday/off keep their precedence above.
    const absentFrom = winI ? winI.endInstant.getTime() : dayWin.end.getTime()
    status = absentFrom <= now.getTime() ? 'ABSENT' : 'PENDING'
  } else if (punches.length === 1) {
    status = 'INCOMPLETE'
  } else if (pairing.pairs.length > 0) {
    // At least one direction-valid closed pair — presence is proven.
    // (Malformed days with punches but zero valid pairs fall through to
    // INCOMPLETE below instead of being fabricated as PRESENT.)
    status = 'PRESENT'
  } else {
    status = 'INCOMPLETE'
  }

  return {
    personId,
    date: day,
    status,
    shiftId: shift?.id ?? null,
    firstIn,
    lastOut,
    workedMinutes: worked,
    lateMinutes,
    earlyLeaveMinutes,
    overtimeMinutes,
    payableOvertimeMinutes,
    leaveTypeId,
    leaveMinutes,
    missionMinutes,
    nightMinutes,
    reviewNeeded: pairing.anomalies.length > 0,
    pairing,
    // Phase 2 S4 (provenance, D15): deterministic note = pairing anomaly
    // codes, then the EDITED_PUNCHES code (n = edited punches among THIS
    // workday's input punches — audit-grade traceability without free text;
    // the edit reason itself stays in AuditLog, never in this note).
    // recalcRange appends the attribution codes AFTER these.
    note: [pairing.anomalies.length ? anomalySummary(pairing.anomalies) : '', editedPunchCount > 0 ? `EDITED_PUNCHES:${editedPunchCount}` : '']
      .filter(Boolean)
      .join('|') || null,
  }
}

/**
 * Load ALL shifts as engine Lite objects (segments ordered).
 *
 * Phase 2 S3 review fix 2: no `isActive` filter on the CALCULATION path — a
 * shift once assigned to a past date stays resolvable for that date even
 * after being deactivated (its historical rows keep computing with it and
 * never degrade to NO_SHIFT/fallback). `isActive=false` gates NEW assignment
 * selection only (assignments API/UI), never history resolution.
 *
 * NOTE (documented limitation, docs/TIME-POLICIES.md): EDITING a shift's
 * segment definition retroactively changes every historical day that used
 * it — the engine resolves by reference, it does not version definitions.
 * Recommended operator practice: deactivate the shift and create a new one
 * instead of editing an in-use definition.
 */
async function loadShiftMap(): Promise<Map<string, ShiftLite>> {
  const shifts = await db.shift.findMany({ include: { segments: true } })
  return new Map<string, ShiftLite>(
    shifts.map((s) => [
      s.id,
      {
        id: s.id,
        name: s.name,
        lateGraceMin: s.lateGraceMin,
        earlyGraceMin: s.earlyGraceMin,
        overtimeEligible: s.overtimeEligible,
        lateRuleEnabled: s.lateRuleEnabled,
        lateMultiplier: s.lateMultiplier,
        earlyRuleEnabled: s.earlyRuleEnabled,
        earlyMultiplier: s.earlyMultiplier,
        overtimeThresholdMin: s.overtimeThresholdMin,
        segments: s.segments
          .sort((a, b) => a.order - b.order)
          .map((seg) => ({ startMin: seg.startMin, endMin: seg.endMin, breakMin: seg.breakMin })),
      },
    ]),
  )
}

/**
 * Assignment-history-aware resolver: the shift applicable ON a given day —
 * ShiftAssignment for that day (explicit OFF → null), else the person's
 * DATED default shift for that day (Phase 2 S3 review fix 1: the latest
 * DefaultShiftHistory entry with effectiveFrom <= that day; days before the
 * earliest entry take the earliest entry's shift — the documented
 * backward-extension of the legacy era, never a fabricated row). Today's
 * default is never applied to other days. Used for ATTRIBUTION (no
 * holiday/Friday suppression: attribution is data-driven; off-ness is a
 * per-row calculation flag, not an attribution input).
 */
function buildShiftResolver(
  personId: string,
  defaultEntries: DatedDefaultShiftEntry[],
  assignMap: Map<string, { shiftId: string | null }>,
  shiftMap: Map<string, ShiftLite>,
): (day: Date) => ShiftCtx | null {
  return (day: Date) => {
    const assign = assignMap.get(`${personId}|${markerKey(day)}`)
    const shiftId = assign ? assign.shiftId : resolveDatedDefaultShiftId(defaultEntries, day)
    if (!shiftId) return null
    const shift = shiftMap.get(shiftId)
    if (!shift) return null
    return { segments: shift.segments }
  }
}

/**
 * Recalculate & persist daily attendance for a set of persons over a date
 * range of WORKDAYS (day markers).
 *
 * Phase 2 S3 (workday_policy = shift): every punch is attributed to the START
 * DAY of the shift whose window contains it (assignment-history aware, via
 * src/lib/workday.ts) — NOT to the UTC-midnight window of the calendar day.
 * Night-shift punches after midnight land on the shift-start workday; a punch
 * is computed in exactly one workday (never lost, never duplicated). Leave and
 * mission coverage uses the workday's coverage window partition (also never
 * credited to two days). Fallback punches (no/malformed shift, out of window)
 * keep the Tehran calendar day and are surfaced in `note` with reason codes.
 */
export async function recalcRange(personIds: string[], start: Date, end: Date): Promise<number> {
  if (!personIds.length) return 0
  const dayStart = startOfUTCDay(start)
  const dayEnd = startOfUTCDay(end)
  const now = new Date()

  const persons = await db.personnel.findMany({
    where: { id: { in: personIds } },
    include: { defaultShift: { include: { segments: true } } },
  })

  const shiftMap = await loadShiftMap()

  // Phase 2 S3 review fix 1: dated default-shift history (entries per person;
  // persons with a default but no history rows yet fall back to the current
  // default over the whole timeline — in-memory legacy fallback, never stored).
  const currentDefaults = new Map(persons.map((p) => [p.id, p.defaultShiftId]))
  const defaultEntries = await loadDatedDefaultShiftEntries(
    persons.map((p) => p.id),
    currentDefaults,
  )

  const holidays = await db.holiday.findMany({ where: { date: { gte: dayStart, lte: dayEnd } } })
  const holidayKeys = new Set(holidays.map((h) => h.date.toISOString().slice(0, 10)))

  // attribution candidate span: punches of Tehran days [start .. end+1] can
  // only start from assignments of [start-2 .. end+1]
  const assignments = await db.shiftAssignment.findMany({
    where: { personId: { in: personIds }, date: { gte: addDaysMarker(dayStart, -2), lte: addDaysMarker(dayEnd, 1) } },
  })
  const assignMap = new Map<string, { shiftId: string | null }>()
  for (const a of assignments) assignMap.set(`${a.personId}|${a.date.toISOString().slice(0, 10)}`, { shiftId: a.shiftId })

  // overtime threshold (Setting ot_threshold_minutes; default 30)
  const otThresholdMinutes = await readOtThresholdMinutes()

  // Phase 3 stage 6 (item 6): prefetch the recorded manual overrides of the
  // range — they are RE-APPLIED on top of every recomputed day (an override
  // never silently evaporates in a recalc; docs/DIRECTION… see docs/DB-ADMIN
  // & the suite section). Cleared rows (manualOverride=null) are absent here
  // and compute purely.
  const existingRows = await db.dailyAttendance.findMany({
    where: { personId: { in: personIds }, date: { gte: dayStart, lte: dayEnd } },
    select: { personId: true, date: true, manualOverride: true, reviewStatus: true },
  })
  const overrideMap = new Map<string, DailyOverrideJson | null>()
  const reviewStatusMap = new Map<string, string>()
  for (const r of existingRows) {
    if (r.manualOverride) overrideMap.set(`${r.personId}|${r.date.toISOString().slice(0, 10)}`, parseOverrideJson(r.manualOverride))
    reviewStatusMap.set(`${r.personId}|${r.date.toISOString().slice(0, 10)}`, r.reviewStatus)
  }

  // approved overtime minutes per (person, workday) — PENDING/REJECTED excluded.
  // Phase 2 S3 review fix 5 guard: only POSITIVE minutes accumulate — a legacy
  // negative row (creatable before the validation fix) must never REDUCE the
  // approved sum of the day's other requests. The API now rejects such values.
  const otReqs = await db.overtimeRequest.findMany({
    where: { personId: { in: personIds }, status: 'APPROVED', date: { gte: dayStart, lte: dayEnd } },
    select: { personId: true, date: true, minutes: true },
  })
  const otApproved = new Map<string, number>()
  for (const o of otReqs) {
    if (!(o.minutes > 0)) continue
    const k = `${o.personId}|${markerKey(o.date)}`
    otApproved.set(k, (otApproved.get(k) ?? 0) + o.minutes)
  }

  // approved leave/mission spans overlapping the coverage span (one query)
  const coverageSpanStart = tehranDayWindowOfMarker(dayStart).start
  const coverageSpanEnd = tehranDayWindowOfMarker(addDaysMarker(dayEnd, 2)).start
  const leaveReqs = await db.leaveRequest.findMany({
    where: {
      personId: { in: personIds },
      status: 'APPROVED',
      startDateTime: { lt: coverageSpanEnd },
      endDateTime: { gt: coverageSpanStart },
    },
    include: { leaveType: { select: { isMission: true } } },
  })
  const leavesByPerson = new Map<string, typeof leaveReqs>()
  for (const r of leaveReqs) {
    const list = leavesByPerson.get(r.personId) ?? []
    list.push(r)
    leavesByPerson.set(r.personId, list)
  }

  // punch fetch window: any punch whose WORKDAY is in [start..end] lies inside
  // [Tehran midnight of start, Tehran midnight of end+2)
  const punchFrom = tehranDayWindowOfMarker(dayStart).start
  const punchTo = tehranDayWindowOfMarker(addDaysMarker(dayEnd, 2)).start

  let count = 0
  for (const p of persons) {
    const entriesOfP = defaultEntries.get(p.id) ?? []
    const shiftOf = buildShiftResolver(p.id, entriesOfP, assignMap, shiftMap)

    // effective coverage partition over the range (claim-subtracted)
    const coverage = coverageWindowsByDay(dayStart, dayEnd, shiftOf)

    // fetch the person's punches once, attribute each to its workday.
    // Phase 2 S4: `edited` is selected too — provenance (EDITED_PUNCHES note
    // code) needs to know whether this day was computed from manually
    // corrected punches. No raw punch is ever mutated by this (read-only).
    const punches = await db.punchRecord.findMany({
      where: { personId: p.id, timestamp: { gte: punchFrom, lt: punchTo } },
      select: {
        id: true,
        timestamp: true,
        direction: true,
        source: true,
        edited: true,
        deviceDirection: true,
        effectiveDirection: true,
        directionSource: true,
      },
    })
    const byWorkday = new Map<
      string,
      {
        punches: Array<
          PairingPunchInput & {
            id: string
            deviceDirection: string | null
            effectiveDirection: string | null
            directionSource: string | null
          }
        >
        attributions: WorkdayAttribution[]
        editedCount: number
      }
    >()
    for (const pu of punches) {
      const attr = attributePunchWorkday(pu.timestamp, shiftOf, pu.direction)
      const k = markerKey(attr.workday)
      const bucket = byWorkday.get(k) ?? { punches: [], attributions: [], editedCount: 0 }
      bucket.punches.push(pu)
      bucket.attributions.push(attr)
      if (pu.edited) bucket.editedCount++
      byWorkday.set(k, bucket)
    }

    const personLeaves = leavesByPerson.get(p.id) ?? []
    const missionSpans = personLeaves
      .filter((r) => r.leaveType.isMission)
      .map((r) => ({ start: r.startDateTime, end: r.endDateTime }))
    const leaveSpans = personLeaves
      .filter((r) => !r.leaveType.isMission)
      .map((r) => ({ start: r.startDateTime, end: r.endDateTime, leaveTypeId: r.leaveTypeId }))

    for (let d = new Date(dayStart); d <= dayEnd; d = addDays(d, 1)) {
      const key = markerKey(d)
      const assign = assignMap.get(`${p.id}|${key}`)
      // Phase 2 S5 (host-tz independence): the Iranian weekend is detected from
      // the MARKER's own date (faWeekdayOfMarker — UTC getter), never from the
      // host machine's calendar (the legacy local-getter faWeekday was one day
      // off on hosts west of UTC and moved the Friday/weekend suppression to
      // the wrong days; docs/PHASE2-S5-AUDIT.md item S5-A1).
      const isFriday = faWeekdayOfMarker(d) === 6
      const isHoliday = holidayKeys.has(key)

      let shift: ShiftLite | null = null
      let isOff = false
      if (assign) {
        if (assign.shiftId) shift = shiftMap.get(assign.shiftId) ?? null
        else isOff = true // explicit off day
      } else {
        // dated default for THIS day (review fix 1) — never the current value
        const defId = resolveDatedDefaultShiftId(entriesOfP, d)
        if (defId) {
          if (isHoliday || isFriday) {
            isOff = true
          } else {
            shift = shiftMap.get(defId) ?? null
          }
        } else {
          // no default shift (as of this day): weekend off; otherwise compute from punches only
          isOff = isFriday || isHoliday
        }
      }

      const bucket = byWorkday.get(key)
      const dayPunches = bucket?.punches ?? []
      const attributions = bucket?.attributions ?? []

      const result = computeDaily({
        personId: p.id,
        day: d,
        shift,
        punches: dayPunches,
        missionSpans,
        leaveSpans,
        coverageIntervals: coverage.get(key) ?? [],
        approvedOvertimeMinutes: otApproved.get(`${p.id}|${key}`) ?? 0,
        otThresholdMinutes,
        editedPunchCount: bucket?.editedCount ?? 0,
        isHoliday,
        isOff: isOff && !shift,
        now,
      })

      // note = pairing anomalies | attribution fallback/ambiguity reasons
      const attrNote = attributionSummary(attributions)
      const composedNote = [result.note, attrNote].filter(Boolean).join('|') || null

      // Phase 3 stage 6 (item 6): apply the RECORDED manual override on top of
      // the computed day — an administrative correction survives recalculation
      // by design (the override is re-applied, never dropped). The note carries
      // the MANUAL_OVERRIDE marker (or the override's own note) for the UI badge.
      const ov = overrideMap.get(`${p.id}|${key}`)
      const row = { ...result }
      let finalNote = composedNote
      if (ov) {
        if (ov.status) row.status = ov.status
        if (ov.workedMinutes != null) row.workedMinutes = ov.workedMinutes
        if (ov.lateMinutes != null) row.lateMinutes = ov.lateMinutes
        if (ov.earlyLeaveMinutes != null) row.earlyLeaveMinutes = ov.earlyLeaveMinutes
        finalNote = ov.note ?? [composedNote, 'MANUAL_OVERRIDE'].filter(Boolean).join('|')
      }
      const note = finalNote

      // ---- v1.9.3 (§1.3): persist the EFFECTIVE direction + source of every
      // punch of this workday — a projection of the pairing result computed
      // INSIDE computeDaily (no second algorithm). Only changed rows are
      // written (idempotent recalc). Punch timestamps/direction/device values
      // are NEVER touched here.
      if (dayPunches.length > 0) {
        const projection = projectEffectiveDirections(dayPunches, result.pairing)
        const groups = new Map<string, { eff: string | null; src: string | null; ids: string[] }>()
        dayPunches.forEach((pu, i) => {
          const proj = projection[i]
          const eff = proj.direction
          const src = proj.source
          if (pu.effectiveDirection === eff && pu.directionSource === src) return // unchanged
          const gk = `${eff ?? 'NULL'}|${src}`
          const g = groups.get(gk) ?? { eff, src, ids: [] }
          g.ids.push(pu.id)
          groups.set(gk, g)
        })
        for (const g of groups.values()) {
          await db.punchRecord.updateMany({
            where: { id: { in: g.ids } },
            data: { effectiveDirection: g.eff, directionSource: g.src },
          })
        }
      }

      // ---- v1.9.3 (§4): review status is DERIVED from the current data
      // (anomalies → NEEDED), but a manager's RESOLVED decision and its
      // note/outcome/auditor fields are never overwritten by a recalc.
      const existingReview = reviewStatusMap.get(`${p.id}|${key}`)
      const reviewStatus = result.reviewNeeded
        ? existingReview === 'RESOLVED'
          ? 'RESOLVED'
          : 'NEEDED'
        : 'NONE'

      // strip engine-only fields before persisting (pairing/reviewNeeded are
      // computation artifacts, not DailyAttendance columns)
      const { pairing: _pairing, reviewNeeded: _rn, ...dbRow } = row
      await db.dailyAttendance.upsert({
        where: { personId_date: { personId: p.id, date: d } },
        create: { ...dbRow, reviewStatus, note },
        update: {
          status: row.status,
          shiftId: row.shiftId,
          firstIn: row.firstIn,
          lastOut: row.lastOut,
          workedMinutes: row.workedMinutes,
          lateMinutes: row.lateMinutes,
          earlyLeaveMinutes: row.earlyLeaveMinutes,
          overtimeMinutes: row.overtimeMinutes,
          payableOvertimeMinutes: row.payableOvertimeMinutes,
          leaveTypeId: row.leaveTypeId,
          leaveMinutes: row.leaveMinutes,
          missionMinutes: row.missionMinutes,
          nightMinutes: row.nightMinutes,
          reviewStatus,
          note,
        },
      })
      count++
    }
  }
  return count
}

/**
 * Recalculate the WORKDAYS actually affected by an attendance event at `ts`
 * (fire-and-forget safe).
 *
 * Phase 2 S3: the affected workdays are the attribution of the triggering
 * instant ITSELF plus the workdays of every punch in that Tehran calendar
 * day — so a night-shift punch after midnight recomputes the SHIFT-START day,
 * and a moved/deleted punch recomputes the row that previously contained it.
 */
export async function recalcDayForPerson(personId: string, ts: Date, direction?: string | null) {
  const person = await db.personnel.findUnique({
    where: { id: personId },
    include: { defaultShift: { include: { segments: true } } },
  })
  if (!person) return 0

  const day = dayMarkerOf(ts)
  const assigns = await db.shiftAssignment.findMany({
    where: { personId, date: { gte: addDaysMarker(day, -2), lte: day } },
  })
  const assignMap = new Map<string, { shiftId: string | null }>()
  for (const a of assigns) assignMap.set(`${a.personId}|${a.date.toISOString().slice(0, 10)}`, { shiftId: a.shiftId })

  const shiftMap = await loadShiftMap()
  // dated default-shift history (review fix 1) — same resolution as recalcRange
  const defaultEntries = await loadDatedDefaultShiftEntries([personId], new Map([[personId, person.defaultShiftId]]))
  const entriesOfP = defaultEntries.get(personId) ?? []
  const shiftOf = buildShiftResolver(personId, entriesOfP, assignMap, shiftMap)

  const workdays = new Set<string>() // markerKey strings — UTC-midnight markers
  workdays.add(markerKey(attributePunchWorkday(ts, shiftOf, direction).workday))
  const dayWin = tehranDayWindowOfMarker(day)
  const dayPunches = await db.punchRecord.findMany({
    where: { personId, timestamp: { gte: dayWin.start, lt: dayWin.end } },
    select: { timestamp: true, direction: true },
  })
  for (const pu of dayPunches) {
    workdays.add(markerKey(attributePunchWorkday(pu.timestamp, shiftOf, pu.direction).workday))
  }

  const markers = [...workdays].sort()
  const first = new Date(`${markers[0]}T00:00:00.000Z`)
  const last = new Date(`${markers[markers.length - 1]}T00:00:00.000Z`)
  return recalcRange([personId], first, last)
}
