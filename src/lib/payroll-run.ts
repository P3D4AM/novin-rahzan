/**
 * v1.9.3 (§7) — payroll RUN orchestration (DB layer).
 * =====================================================================
 * Builds/updates PayrollRun + PayrollLine rows from:
 *   * DailyAttendance aggregates of the Jalali month (the attendance engine's
 *     DERIVED data — this module never touches punches),
 *   * the employee's salary profile effective at the period start,
 *   * APPROVED PayrollYearRule rows of that Jalali year,
 *   * company policy Settings (ot rates/method).
 *
 * Payroll data is sensitive: every route calling into this module requires
 * ADMIN (or SUPER_ADMIN). FINALIZED runs are frozen — only amendments
 * (amendedFromLineId + audit) can correct them.
 */

import { db } from '@/lib/db'
import { jalaliMonthRange, jalaliOfMarker, type DayMarker } from '@/lib/time'
import {
  computePayrollLine,
  resolveProfileAt,
  type PayrollCompanySettings,
  type PayLineItem,
  type SalaryProfileLite,
  type WorkdayAggregates,
  type YearRules,
} from '@/lib/payroll'

export interface RunComputationResult {
  runId: string
  lines: number
  skippedNoProfile: string[]
  warnings: string[]
}

/** Read the company-policy payroll settings (with safe defaults). */
export async function readPayrollSettings(): Promise<PayrollCompanySettings> {
  const rows = await db.setting.findMany({
    where: { id: { in: ['ot_pay_method', 'ot_fixed_hourly', 'ot_rate_normal', 'ot_rate_holiday', 'ot_rate_night'] } },
  })
  const map: Record<string, string> = {}
  for (const r of rows) map[r.id] = r.value
  const num = (v: string | undefined, d: number) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : d
  }
  return {
    otPayMethod: map.ot_pay_method === 'FIXED_HOURLY' || map.ot_pay_method === 'LEGAL' ? map.ot_pay_method : 'WAGE_MULTIPLIER',
    otFixedHourly: num(map.ot_fixed_hourly, 0),
    otRateNormal: num(map.ot_rate_normal, 1.4),
    otRateHoliday: num(map.ot_rate_holiday, 2.0),
    otRateNight: num(map.ot_rate_night, 1.35),
  }
}

/** APPROVED rules of a Jalali year keyed by rule key (DRAFT/REJECTED never used). */
export async function readApprovedYearRules(jYear: number): Promise<YearRules> {
  const rows = await db.payrollYearRule.findMany({ where: { jYear, status: 'APPROVED' } })
  const rules: YearRules = {}
  for (const r of rows) {
    let valueJson: unknown
    if (r.valueJson) {
      try {
        valueJson = JSON.parse(r.valueJson)
      } catch {
        valueJson = undefined
      }
    }
    rules[r.key] = { value: r.value, unit: r.unit, valueJson }
  }
  return rules
}

/** Project one employee's DailyAttendance rows of the period into engine
 *  aggregates. Days with UNRESOLVED review (reviewStatus NEEDED) contribute
 *  NO overtime pay (task §6: incomplete/ambiguous punches must not produce
 *  definitive overtime) — they are reported as warnings instead. */
export async function collectAggregates(
  personId: string,
  from: DayMarker,
  to: DayMarker,
): Promise<{ aggregates: WorkdayAggregates; reviewPendingDays: string[] }> {
  const rows = await db.dailyAttendance.findMany({
    where: { personId, date: { gte: from, lte: to } },
    include: { leaveType: { select: { isSick: true, paid: true, isMission: true } } },
    orderBy: { date: 'asc' },
  })
  const daysInMonth = Math.round((to.getTime() - from.getTime()) / 86400000) + 1
  const agg: WorkdayAggregates = {
    daysInMonth,
    presentDays: 0,
    absentDays: 0,
    leaveDaysAnnual: 0,
    leaveDaysSick: 0,
    leaveDaysUnpaid: 0,
    missionDays: 0,
    workedMinutes: 0,
    lateMinutes: 0,
    earlyMinutes: 0,
    overtimeMinutes: 0,
    holidayOvertimeMinutes: 0,
    nightMinutes: 0,
  }
  const reviewPendingDays: string[] = []
  for (const r of rows) {
    const dayEq = (min: number) => min / 480 // 8-hour day equivalent
    if (r.status === 'PRESENT' || r.status === 'INCOMPLETE') agg.presentDays += 1
    if (r.status === 'ABSENT') agg.absentDays += 1
    if (r.status === 'MISSION') agg.missionDays += dayEq(Math.max(r.missionMinutes, r.leaveMinutes))
    if (r.leaveMinutes > 0 && r.leaveTypeId && r.leaveType) {
      if (r.leaveType.isMission) {
        if (r.status !== 'MISSION') agg.missionDays += 0 // mission handled above
      } else if (r.leaveType.isSick) {
        agg.leaveDaysSick += dayEq(r.leaveMinutes)
      } else if (r.leaveType.paid) {
        agg.leaveDaysAnnual += dayEq(r.leaveMinutes)
      } else {
        agg.leaveDaysUnpaid += dayEq(r.leaveMinutes)
      }
    }
    agg.workedMinutes += r.workedMinutes
    agg.lateMinutes += r.lateMinutes
    agg.earlyMinutes += r.earlyLeaveMinutes
    agg.nightMinutes += r.nightMinutes
    // overtime PAY uses the payable (approved-capped) minutes; unresolved
    // review days contribute none and are surfaced as warnings instead
    if (r.reviewStatus === 'NEEDED') {
      reviewPendingDays.push(r.date.toISOString().slice(0, 10))
    } else if (r.status === 'HOLIDAY' || r.status === 'OFF') {
      agg.holidayOvertimeMinutes += r.payableOvertimeMinutes
    } else {
      agg.overtimeMinutes += r.payableOvertimeMinutes
    }
  }
  return { aggregates: agg, reviewPendingDays }
}

/** Load + project a SalaryProfile row into the engine's lite shape. */
export function profileToLite(p: {
  contractType: string
  baseSalaryMonthly: number
  dailyWage: number | null
  housingAllowance: number
  foodAllowance: number
  childAllowance: number
  childCount: number
  baseSeniority: number
  otherAllowancesJson: string | null
  otherDeductionsJson: string | null
  insuranceStatus: string
  taxStatus: string
  otPayMethod: string | null
  otFixedHourly: number | null
  otWageMultiplier: number | null
}): SalaryProfileLite {
  let otherAllowances: SalaryProfileLite['otherAllowances'] = []
  let otherDeductions: SalaryProfileLite['otherDeductions'] = []
  try {
    const a = p.otherAllowancesJson ? JSON.parse(p.otherAllowancesJson) : []
    if (Array.isArray(a)) {
      otherAllowances = a
        .filter((x): x is { key: string; label: string; amount: number; insuranceSubject?: boolean; taxSubject?: boolean } => typeof x?.key === 'string' && typeof x?.amount === 'number')
        .map((x) => ({ ...x, amount: Math.round(x.amount) }))
    }
  } catch { /* corrupt JSON ignored — the rest of the line still computes */ }
  try {
    const d = p.otherDeductionsJson ? JSON.parse(p.otherDeductionsJson) : []
    if (Array.isArray(d)) {
      otherDeductions = d
        .filter((x): x is { key: string; label: string; amount: number } => typeof x?.key === 'string' && typeof x?.amount === 'number')
        .map((x) => ({ ...x, amount: Math.round(x.amount) }))
    }
  } catch { /* ignored */ }
  return {
    personnelId: '',
    contractType: p.contractType,
    baseSalaryMonthly: Math.round(p.baseSalaryMonthly),
    dailyWage: p.dailyWage,
    housingAllowance: Math.round(p.housingAllowance),
    foodAllowance: Math.round(p.foodAllowance),
    childAllowance: Math.round(p.childAllowance),
    childCount: Math.max(0, Math.round(p.childCount)),
    baseSeniority: Math.round(p.baseSeniority),
    otherAllowances,
    otherDeductions,
    insuranceStatus: p.insuranceStatus,
    taxStatus: p.taxStatus,
    otPayMethod: p.otPayMethod,
    otFixedHourly: p.otFixedHourly,
    otWageMultiplier: p.otWageMultiplier,
  }
}

/**
 * Create (or recompute) a DRAFT run for a Jalali month. A FINALIZED run is
 * never touched (400 — amendments only). Returns per-run stats.
 */
export async function computePayrollRun(input: { jYear: number; jMonth: number }): Promise<RunComputationResult> {
  const range = jalaliMonthRange(input.jYear, input.jMonth)
  if (!range) throw new Error('بازه ماه نامعتبر است')
  const from = range.startMarker
  const to = range.endMarker
  const existing = await db.payrollRun.findUnique({ where: { jYear_jMonth: { jYear: input.jYear, jMonth: input.jMonth } } })
  if (existing?.status === 'FINALIZED') {
    throw new Error('این دوره نهایی شده است — تغییر مستقیم مجاز نیست؛ از مسیر اصلاحیه استفاده کنید')
  }
  const run =
    existing ??
    (await db.payrollRun.create({
      data: {
        jYear: input.jYear,
        jMonth: input.jMonth,
        periodStart: from,
        periodEnd: to,
      },
    }))
  // DRAFT runs are fully recomputed on every call
  await db.payrollLine.deleteMany({ where: { runId: run.id, amendedFromLineId: null } })

  const [rules, settings, persons] = await Promise.all([
    readApprovedYearRules(input.jYear),
    readPayrollSettings(),
    db.personnel.findMany({ where: { status: 'ACTIVE' }, orderBy: { personnelCode: 'asc' } }),
  ])
  const personIds = persons.map((p) => p.id)
  const profiles = personIds.length
    ? await db.salaryProfile.findMany({ where: { personnelId: { in: personIds } }, orderBy: { effectiveFrom: 'asc' } })
    : []
  const byPerson = new Map<string, typeof profiles>()
  for (const pr of profiles) {
    const list = byPerson.get(pr.personnelId) ?? []
    list.push(pr)
    byPerson.set(pr.personnelId, list)
  }

  const skippedNoProfile: string[] = []
  const warnings: string[] = []
  let lines = 0
  for (const person of persons) {
    const profile = resolveProfileAt(byPerson.get(person.id) ?? [], from)
    if (!profile) {
      skippedNoProfile.push(`${person.firstName} ${person.lastName} (${person.personnelCode})`)
      continue
    }
    const { aggregates, reviewPendingDays } = await collectAggregates(person.id, from, to)
    const lite = { ...profileToLite(profile), personnelId: person.id }
    const result = computePayrollLine({ profile: lite, aggregates, rules, settings })
    const lineWarnings = [...result.warnings]
    if (reviewPendingDays.length) {
      lineWarnings.push(`${reviewPendingDays.length} روز نیازمند بازبینی — اضافه‌کاری آن روزها در پرداخت لحاظ نشد (${reviewPendingDays.slice(0, 5).join('،')}${reviewPendingDays.length > 5 ? '…' : ''})`)
    }
    await db.payrollLine.create({
      data: {
        runId: run.id,
        personnelId: person.id,
        salaryProfileId: profile.id,
        snapshotJson: JSON.stringify({
          profile: lite,
          rules,
          settings,
          period: { jYear: input.jYear, jMonth: input.jMonth, from: from.toISOString(), to: to.toISOString() },
        }),
        workedMinutes: aggregates.workedMinutes,
        presentDays: Math.round(aggregates.presentDays * 100) / 100,
        absentDays: Math.round(aggregates.absentDays * 100) / 100,
        leaveDaysAnnual: Math.round(aggregates.leaveDaysAnnual * 100) / 100,
        leaveDaysSick: Math.round(aggregates.leaveDaysSick * 100) / 100,
        leaveDaysUnpaid: Math.round(aggregates.leaveDaysUnpaid * 100) / 100,
        missionDays: Math.round(aggregates.missionDays * 100) / 100,
        lateMinutes: aggregates.lateMinutes,
        earlyMinutes: aggregates.earlyMinutes,
        overtimeMinutes: aggregates.overtimeMinutes,
        holidayOvertimeMinutes: aggregates.holidayOvertimeMinutes,
        nightMinutes: aggregates.nightMinutes,
        earningsJson: JSON.stringify(result.earnings),
        deductionsJson: JSON.stringify(result.deductions),
        grossEarnings: result.grossEarnings,
        totalDeductions: result.totalDeductions,
        netPay: result.netPay,
        warningsJson: lineWarnings.length ? JSON.stringify(lineWarnings) : null,
      },
    })
    lines++
    for (const w of lineWarnings) {
      const key = w.split(':')[0]
      if (!warnings.some((x) => x.startsWith(key))) warnings.push(w)
    }
  }
  await db.payrollRun.update({ where: { id: run.id }, data: { updatedAt: new Date() } })
  return { runId: run.id, lines, skippedNoProfile, warnings }
}

/** Parse a stored line's JSON columns (defensive). */
export function parseLineJson<T = PayLineItem>(s: string): T[] {
  try {
    const v = JSON.parse(s)
    return Array.isArray(v) ? (v as T[]) : []
  } catch {
    return []
  }
}

/** The Jalali year/month of a marker (for defaults in the UI/API). */
export function markerJalali(day: Date): { jy: number; jm: number } {
  const { jy, jm } = jalaliOfMarker(day)
  return { jy, jm }
}
