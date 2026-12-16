import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, can, resolveScope } from '@/lib/rbac'
import { parseDayParam, tehranDayRangeInstantWindow, markerKey, formatJalaliMarkerWithWeekday } from '@/lib/time'
import { dayDisplayStatus, ENGINE_STATUS_FA, DIRECTION_FA, type DayDisplayStatus } from '@/lib/day-status'
import { buildReportWorkbook, jalaliRangeLabel, xlsxResponse } from '@/lib/report-export'
import { faDigits } from '@/lib/jalali'

/**
 * v1.10.0 (§2 + §5 + §8) — reports.
 *   * ORG SCOPE: reports.view + the acting user's scope (a department manager
 *     reports only their subset; an employee only their own data). The v1.9.3
 *     route handed the WHOLE company to any logged-in user.
 *   * تعجیل filters (late/early/review, server-side on full data).
 *   * Fridays WITHOUT rows are SYNTHESIZED (display-only, no DB writes) so a
 *     Friday never looks "missing".
 *   * Exports use the UNIFIED standard (src/lib/report-export.ts): RTL,
 *     Jalali, Persian status labels, status cell colors + legend sheet.
 */

function fridaysBetween(from: Date, to: Date): Date[] {
  const out: Date[] = []
  const d = new Date(from.getTime())
  while (d <= to) {
    // markers are UTC midnights of Tehran days; Tehran Friday = UTC weekday 5
    if (d.getUTCDay() === 5) out.push(new Date(d.getTime()))
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return out
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await requirePerm('reports.view')
    const scope = await resolveScope(ctx)
    const sp = req.nextUrl.searchParams
    const type = sp.get('type') || 'daily'
    // v1.6.0 (phase 1 stage 3): from/to are DATE-ONLY business days → markers.
    // v1.10.0-audit (§4): the PAYROLL report is RUN-scoped, not date-scoped —
    // from/to are OPTIONAL for it (the UI legitimately sends only runId; the
    // previous unconditional 400 made the payroll report tab permanently
    // empty — a real v1.10.0 defect caught by the table-coverage suite).
    const from = parseDayParam(sp.get('from'))
    const to = parseDayParam(sp.get('to'))
    const departmentId = sp.get('departmentId') || ''
    const personIdParam = sp.get('personId') || ''
    const canExport = can(ctx, 'reports.export')

    // ---- v1.10.0 (§5): server-side filters (full data, not the page) ----
    const late = sp.get('late')
    const early = sp.get('early')
    const review = sp.get('review') // '1' = only review-needed days
    const q = sp.get('q')?.trim() || ''

    // v1.9.3 (8): PAYROLL report — per-run lines + comparison with the
    // previous period. payroll.view permission (salary data).
    // v1.10.1 (final-audit §6): ORG SCOPE enforced — a scoped viewer sees ONLY
    // their subset's lines/amendments/totals (salary data never leaves the
    // authorized circle; a run with nothing visible is indistinguishable
    // from "no run").
    if (type === 'payroll') {
      await requirePerm('payroll.view')
      const runId = sp.get('runId') || ''
      const run = runId
        ? await db.payrollRun.findUnique({ where: { id: runId } })
        : await db.payrollRun.findFirst({ orderBy: [{ jYear: 'desc' }, { jMonth: 'desc' }] })
      if (!run) return NextResponse.json({ type, run: null, lines: [], previous: null, scopeLimited: !scope.all })
      const payScopeWhere = scope.all ? {} : (!scope.ids.size ? { id: '___NONE___' } : { id: { in: [...scope.ids] } })
      const lines = (await db.payrollLine.findMany({
        where: { runId: run.id, personnel: payScopeWhere },
        include: { personnel: { select: { personnelCode: true, firstName: true, lastName: true, department: { select: { name: true } } } } },
        orderBy: { personnel: { personnelCode: 'asc' } },
      }))
      if (!scope.all && !lines.length) {
        return NextResponse.json({ type, run: null, lines: [], previous: null, scopeLimited: true })
      }
      // v1.10.0 (§3): amendments are visible rows — never silently merged
      const amendments = await db.payrollAmendment.findMany({
        where: { runId: run.id, personnel: payScopeWhere },
        include: { personnel: { select: { personnelCode: true } } },
        orderBy: { createdAt: 'asc' },
      })
      const amendByLine = new Map<string, typeof amendments>()
      for (const a of amendments) {
        const arr = amendByLine.get(a.sourceLineId) ?? []
        arr.push(a)
        amendByLine.set(a.sourceLineId, arr)
      }
      let prevMonth = run.jMonth - 1
      let prevYear = run.jYear
      if (prevMonth === 0) { prevMonth = 12; prevYear -= 1 }
      const prevRun = await db.payrollRun.findUnique({ where: { jYear_jMonth: { jYear: prevYear, jMonth: prevMonth } } })
      const prevLines = prevRun
        ? await db.payrollLine.findMany({ where: { runId: prevRun.id }, select: { personnelId: true, netPay: true, grossEarnings: true, totalDeductions: true } })
        : []
      const prevBy = new Map(prevLines.map((l) => [l.personnelId, l]))
      const rows = lines.map((l) => {
        const prev = prevBy.get(l.personnelId)
        const amends = amendByLine.get(l.id) ?? []
        const approvedDelta = amends.filter((a) => a.status === 'APPROVED').reduce((s, a) => s + (a.newNetPay - a.oldNetPay), 0)
        return {
          lineId: l.id, personId: l.personnelId, code: l.personnel.personnelCode,
          name: `${l.personnel.firstName} ${l.personnel.lastName}`,
          department: l.personnel.department?.name ?? '-',
          presentDays: l.presentDays, absentDays: l.absentDays,
          leaveDaysAnnual: l.leaveDaysAnnual, leaveDaysSick: l.leaveDaysSick,
          overtimeMinutes: l.overtimeMinutes + l.holidayOvertimeMinutes, nightMinutes: l.nightMinutes,
          grossEarnings: l.grossEarnings, totalDeductions: l.totalDeductions, netPay: l.netPay,
          effectiveNetPay: l.netPay + approvedDelta,
          adjusted: l.adjusted,
          amendments: amends.map((a) => ({
            id: a.id, status: a.status, reason: a.reason, oldNetPay: a.oldNetPay, newNetPay: a.newNetPay,
            adjustments: JSON.parse(a.adjustmentsJson || '[]'),
            createdBy: a.createdBy, approvedBy: a.approvedBy, approvedAt: a.approvedAt, createdAt: a.createdAt,
          })),
          prevNetPay: prev?.netPay ?? null,
          delta: prev ? l.netPay - prev.netPay : null,
        }
      })
      // v1.10.1 (§6): previous-period comparison is scope-bounded too — an
      // out-of-scope person's old salary must not appear in ANY aggregate.
      const prevTotals = prevRun
        ? prevLines.filter((l) => scope.all || scope.ids.has(l.personnelId)).reduce((s, l) => s + l.netPay, 0)
        : null
      return NextResponse.json({
        type, run: { id: run.id, jYear: run.jYear, jMonth: run.jMonth, status: run.status, finalizedAt: run.finalizedAt },
        scopeLimited: !scope.all,
        lines: rows,
        totals: {
          gross: rows.reduce((s, r) => s + r.grossEarnings, 0),
          deductions: rows.reduce((s, r) => s + r.totalDeductions, 0),
          net: rows.reduce((s, r) => s + r.netPay, 0),
          effectiveNet: rows.reduce((s, r) => s + r.effectiveNetPay, 0),
          prevNet: prevTotals,
        },
      })
    }


    // payroll returned above — from here on the date-scoped report types
    // (daily/monthly/attendance) REQUIRE a valid range (type narrowing too)
    if (!from || !to) throw new ApiError(400, 'بازه تاریخ نامعتبر')

    // ---- scope enforcement (§2) ----
    const personWhere: Record<string, unknown> = { status: 'ACTIVE' }
    if (departmentId) personWhere.departmentId = departmentId
    if (!scope.all) {
      const ids = [...scope.ids]
      personWhere.id = { in: ids.length ? ids : ['___NONE___'] }
    } else if (personIdParam) {
      personWhere.id = personIdParam
    }
    if (q) {
      personWhere.AND = [
        ...(Array.isArray(personWhere.AND) ? personWhere.AND : []),
        { OR: [{ firstName: { contains: q } }, { lastName: { contains: q } }, { personnelCode: { contains: q } }] },
      ]
    }
    const persons = await db.personnel.findMany({
      where: personWhere,
      include: { department: { select: { name: true } }, jobTitle: { select: { name: true } } },
      orderBy: { personnelCode: 'asc' },
    })
    const personIds = persons.map((p) => p.id)

    const dayFilter: Record<string, unknown> = { date: { gte: from, lte: to } }
    if (late === '1') dayFilter.lateMinutes = { gt: 0 }
    if (late === '0') dayFilter.lateMinutes = 0
    if (early === '1') dayFilter.earlyLeaveMinutes = { gt: 0 }
    if (early === '0') dayFilter.earlyLeaveMinutes = 0
    if (review === '1') dayFilter.reviewStatus = 'NEEDED'

    const records = await db.dailyAttendance.findMany({
      where: { personId: { in: personIds }, ...dayFilter },
      include: { shift: { select: { name: true } }, leaveType: { select: { name: true, isSick: true } } },
      orderBy: { date: 'asc' },
      take: 5000,
    })
    const byPerson = new Map<string, typeof records>()
    for (const r of records) {
      const arr = byPerson.get(r.personId) ?? []
      arr.push(r)
      byPerson.set(r.personId, arr)
    }

    const overtimeReqs = await db.overtimeRequest.findMany({
      where: { personId: { in: personIds }, date: { gte: from, lte: to }, status: 'APPROVED' },
    })

    const orgName = (await db.setting.findUnique({ where: { id: 'org_name' } }))?.value ?? 'حضور+'

    // v1.9.3: type=attendance exports its OWN punch-level workbook inside
    // its branch below — the early return here must not swallow it.
    if (sp.get('export') === 'xlsx' && type !== 'attendance' && type !== 'payroll' && canExport) {
      return exportXlsx(type, orgName, persons, byPerson, from, to, ctx.user.fullName)
    }

    // summary per person
    const summary = persons.map((p) => {
      const rs = byPerson.get(p.id) ?? []
      const present = rs.filter((r) => r.status === 'PRESENT' || r.status === 'INCOMPLETE').length
      const absent = rs.filter((r) => r.status === 'ABSENT').length
      const leave = rs.filter((r) => r.status === 'LEAVE').length
      const worked = rs.reduce((a, r) => a + r.workedMinutes, 0)
      const late = rs.reduce((a, r) => a + r.lateMinutes, 0)
      const earlyLeave = rs.reduce((a, r) => a + r.earlyLeaveMinutes, 0)
      const ot = rs.reduce((a, r) => a + r.overtimeMinutes, 0)
      const leaveMin = rs.reduce((a, r) => a + r.leaveMinutes, 0)
      const otApproved = overtimeReqs.filter((o) => o.personId === p.id).reduce((a, o) => a + o.minutes, 0)
      return {
        personId: p.id, code: p.personnelCode, name: `${p.firstName} ${p.lastName}`,
        department: p.department?.name ?? '-', jobTitle: p.jobTitle?.name ?? '-',
        present, absent, leave, workedMinutes: worked, lateMinutes: late, earlyLeaveMinutes: earlyLeave,
        overtimeMinutes: ot, leaveMinutes: leaveMin, otApproved,
      }
    })

    const daily = records.map((r) => {
      const p = persons.find((x) => x.id === r.personId)!
      return {
        date: r.date, personId: r.personId, code: p.personnelCode, name: `${p.firstName} ${p.lastName}`,
        department: p.department?.name ?? '-', shift: r.shift?.name ?? '-',
        status: r.status, statusFa: ENGINE_STATUS_FA[r.status] ?? r.status,
        displayStatus: dayDisplayStatus({ status: r.status, lateMinutes: r.lateMinutes, earlyLeaveMinutes: r.earlyLeaveMinutes, leaveTypeSick: r.leaveType?.isSick }),
        firstIn: r.firstIn, lastOut: r.lastOut, workedMinutes: r.workedMinutes, lateMinutes: r.lateMinutes,
        earlyLeaveMinutes: r.earlyLeaveMinutes, overtimeMinutes: r.overtimeMinutes, leaveMinutes: r.leaveMinutes,
        leaveType: r.leaveType?.name ?? null,
        reviewStatus: r.reviewStatus,
      }
    })

    // v1.9.3 (8): PUNCH-LEVEL report — every punch with its effective
    // direction + source, grouped per person-day, plus review flags.
    if (type === 'attendance') {
      const punchWin = tehranDayRangeInstantWindow(from, to)
      const punches = personIds.length
        ? await db.punchRecord.findMany({
            where: { personId: { in: personIds }, timestamp: punchWin },
            select: {
              id: true, personId: true, timestamp: true, direction: true, deviceDirection: true,
              effectiveDirection: true, directionSource: true, source: true, edited: true, editReason: true,
            },
            orderBy: { timestamp: 'asc' },
            take: 5000,
          })
        : []
      const punchesByPersonDay = new Map<string, typeof punches>()
      for (const pu of punches) {
        const k = `${pu.personId}|${markerKey(new Date(pu.timestamp.getTime()))}`
        const arr = punchesByPersonDay.get(k) ?? []
        arr.push(pu)
        punchesByPersonDay.set(k, arr)
      }
      const attendanceRows: Array<Record<string, unknown>> = []
      for (const r of records) {
        const p = persons.find((x) => x.id === r.personId)
        if (!p) continue
        const key = `${r.personId}|${markerKey(r.date)}`
        const dayPunches = punchesByPersonDay.get(key) ?? []
        // a workday's punches can also arrive on the next calendar day
        // (night shifts) — pull the +1 day bucket too
        const nextKey = `${r.personId}|${markerKey(new Date(r.date.getTime() + 86400000))}`
        const allP = [...dayPunches, ...(punchesByPersonDay.get(nextKey) ?? [])].sort(
          (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
        )
        attendanceRows.push({
          date: r.date, personId: r.personId, code: p.personnelCode, name: `${p.firstName} ${p.lastName}`,
          department: p.department?.name ?? '-', shift: r.shift?.name ?? '-', status: r.status,
          firstIn: r.firstIn, lastOut: r.lastOut, workedMinutes: r.workedMinutes,
          lateMinutes: r.lateMinutes, earlyLeaveMinutes: r.earlyLeaveMinutes,
          overtimeMinutes: r.overtimeMinutes, leaveMinutes: r.leaveMinutes,
          missionMinutes: r.missionMinutes, nightMinutes: r.nightMinutes,
          leaveType: r.leaveType?.name ?? null,
          reviewStatus: r.reviewStatus, reviewNote: r.reviewNote, reviewOutcome: r.reviewOutcome,
          punches: allP.map((pu) => ({
            id: pu.id, timestamp: pu.timestamp, effectiveDirection: pu.effectiveDirection,
            directionSource: pu.directionSource, deviceDirection: pu.deviceDirection,
            source: pu.source, edited: pu.edited,
          })),
        })
      }
      // v1.10.0 (§4): Fridays WITHOUT rows are synthesized per person — display
      // only (no DB write); a Friday never silently disappears from the report.
      if (review !== '1' && late !== '1' && late !== '0' && early !== '1' && early !== '0') {
        const fridays = fridaysBetween(from, to)
        const seen = new Set(records.map((r) => `${r.personId}|${markerKey(r.date)}`))
        for (const p of persons) {
          for (const f of fridays) {
            const k = `${p.id}|${markerKey(f)}`
            if (seen.has(k)) continue
            attendanceRows.push({
              date: f, personId: p.id, code: p.personnelCode, name: `${p.firstName} ${p.lastName}`,
              department: p.department?.name ?? '-', shift: '-', status: 'OFF',
              fridayOnly: true, displayStatus: 'FRIDAY',
              firstIn: null, lastOut: null, workedMinutes: 0,
              lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: 0, leaveMinutes: 0,
              missionMinutes: 0, nightMinutes: 0, leaveType: null,
              reviewStatus: 'NONE', punches: [],
            })
          }
        }
        attendanceRows.sort((a, b) => {
          const da = new Date(a.date as Date).getTime()
          const dbb = new Date(b.date as Date).getTime()
          return da - dbb || String(a.code).localeCompare(String(b.code), 'fa')
        })
      }
      if (sp.get('export') === 'xlsx') {
        if (!canExport) throw new ApiError(403, 'دسترسی لازم را ندارید')
        return exportAttendanceXlsx(orgName, attendanceRows, from, to, ctx.user.fullName)
      }
      return NextResponse.json({ type, from, to, rows: attendanceRows, summary })
    }

    return NextResponse.json({ type, from, to, summary, daily })
  } catch (err) {
    return fail(err)
  }
}

/** v1.10.0 (§8): attendance (punch-level) Excel export — unified standard. */
function exportAttendanceXlsx(
  orgName: string,
  rows: Array<Record<string, unknown>>,
  from: Date,
  to: Date,
  actingUser: string,
) {
  return (async () => {
    const { DAY_DISPLAY_FA, DAY_DISPLAY_FILL, DAY_DISPLAY_TEXT } = await import('@/lib/day-status')
    const { formatTehranTime } = await import('@/lib/time')
    const body = rows.map((r) => {
      const fridayOnly = !!r.fridayOnly
      const displayStatus = (dayDisplayStatus({
        status: String(r.status ?? 'OFF'),
        lateMinutes: Number(r.lateMinutes ?? 0),
        earlyLeaveMinutes: Number(r.earlyLeaveMinutes ?? 0),
        fridayOnly,
      }) || (r.displayStatus as DayDisplayStatus)) as DayDisplayStatus
      return {
        // v1.10.2 (weekday display): the exported date cell carries the Persian
        // weekday beside the Jalali date — SAME content the on-screen table and
        // the print view show (Excel ↔ UI ↔ print consistency). Display-only.
        date: formatJalaliMarkerWithWeekday(new Date(r.date as string), { fa: true }),
        code: r.code,
        name: r.name,
        department: r.department,
        shift: r.shift,
        status: DAY_DISPLAY_FA[displayStatus],
        // v1.10.1 (§3): Persian digits for times too (the date column already
        // was fa — the times leaked Latin digits "08:32")
        firstIn: r.firstIn ? faDigits(formatTehranTime(new Date(r.firstIn as string))) : '—',
        lastOut: r.lastOut ? faDigits(formatTehranTime(new Date(r.lastOut as string))) : '—',
        workedHours: Math.round(Number(r.workedMinutes ?? 0) / 6) / 10,
        lateMinutes: Number(r.lateMinutes ?? 0),
        earlyLeaveMinutes: Number(r.earlyLeaveMinutes ?? 0),
        overtimeHours: Math.round(Number(r.overtimeMinutes ?? 0) / 6) / 10,
        leaveHours: Math.round(Number(r.leaveMinutes ?? 0) / 6) / 10,
        missionHours: Math.round(Number(r.missionMinutes ?? 0) / 6) / 10,
        nightHours: Math.round(Number(r.nightMinutes ?? 0) / 6) / 10,
        review: r.reviewStatus === 'NEEDED' ? 'نیازمند بازبینی' : r.reviewStatus === 'RESOLVED' ? 'بازبینی شده' : '—',
        punchCount: Array.isArray(r.punches) ? (r.punches as unknown[]).length : 0,
        __status: displayStatus,
      }
    })
    const buf = await buildReportWorkbook({
      orgName,
      reportTitle: 'تردد (سطح رکورد)',
      rangeLabel: jalaliRangeLabel(from, to),
      actingUser,
      sheetName: 'گزارش تردد',
      columns: [
        { key: 'date', fa: 'تاریخ', width: 14 },
        { key: 'code', fa: 'کد پرسنلی', width: 12 },
        { key: 'name', fa: 'نام و نام خانوادگی', width: 24 },
        { key: 'department', fa: 'دپارتمان', width: 16 },
        { key: 'shift', fa: 'شیفت', width: 14 },
        { key: 'status', fa: 'وضعیت', width: 18, kind: 'status' },
        { key: 'firstIn', fa: 'اولین ورود', width: 11, kind: 'time' },
        { key: 'lastOut', fa: 'آخرین خروج', width: 11, kind: 'time' },
        { key: 'workedHours', fa: 'ساعت کارکرد', width: 12, kind: 'number' },
        { key: 'lateMinutes', fa: 'دقیقه تأخیر', width: 12, kind: 'number' },
        { key: 'earlyLeaveMinutes', fa: 'دقیقه تعجیل', width: 12, kind: 'number' },
        { key: 'overtimeHours', fa: 'ساعت اضافه‌کاری', width: 13, kind: 'number' },
        { key: 'leaveHours', fa: 'ساعت مرخصی', width: 12, kind: 'number' },
        { key: 'missionHours', fa: 'ساعت مأموریت', width: 12, kind: 'number' },
        { key: 'nightHours', fa: 'ساعت شب‌کاری', width: 12, kind: 'number' },
        { key: 'review', fa: 'بازبینی', width: 14 },
        { key: 'punchCount', fa: 'تعداد تردد', width: 12, kind: 'number' },
      ],
      rows: body,
      statusOf: (r) => String(r.__status ?? ''),
      summaryRows: [
        // v1.10.1 (§3): Persian digits in every visible summary value
        { label: 'مجموع ساعت کارکرد', value: faDigits(String(Math.round(body.reduce((s, r) => s + Number(r.workedHours), 0) * 10) / 10)) },
        { label: 'مجموع دقایق تأخیر', value: faDigits(String(body.reduce((s, r) => s + Number(r.lateMinutes), 0))) },
        { label: 'مجموع دقایق تعجیل', value: faDigits(String(body.reduce((s, r) => s + Number(r.earlyLeaveMinutes), 0))) },
        { label: 'مجموع ساعت اضافه‌کاری', value: faDigits(String(Math.round(body.reduce((s, r) => s + Number(r.overtimeHours), 0) * 10) / 10)) },
      ],
      notes: [
        'زمان‌ها بر پایهٔ منطقهٔ زمانی تهران است.',
        'روزهای جمعهٔ بدون تردد با وضعیت «جمعه (تعطیل هفتگی)» نمایش داده می‌شوند (صرفاً نمایشی — در محاسبات تغییری ایجاد نمی‌کنند).',
      ],
    })
    void DAY_DISPLAY_FILL
    void DAY_DISPLAY_TEXT
    void DIRECTION_FA
    return xlsxResponse(buf, 'hozorplus-report-attendance.xlsx')
  })()
}

function exportXlsx(
  type: string,
  orgName: string,
  persons: Array<{ id: string; personnelCode: string; firstName: string; lastName: string; department?: { name: string } | null }>,
  byPerson: Map<string, Array<{ status: string; workedMinutes: number; lateMinutes: number; earlyLeaveMinutes?: number; overtimeMinutes: number; leaveMinutes: number }>>,
  from: Date,
  to: Date,
  actingUser: string,
) {
  return (async () => {
    const summaryRows = persons.map((p) => {
      const rs = byPerson.get(p.id) ?? []
      return {
        code: p.personnelCode,
        name: `${p.firstName} ${p.lastName}`,
        department: p.department?.name ?? '-',
        presentDays: rs.filter((r) => r.status === 'PRESENT' || r.status === 'INCOMPLETE').length,
        absentDays: rs.filter((r) => r.status === 'ABSENT').length,
        leaveDays: rs.filter((r) => r.status === 'LEAVE').length,
        workedHours: Math.round(rs.reduce((a, r) => a + r.workedMinutes, 0) / 6) / 10,
        lateMinutes: rs.reduce((a, r) => a + r.lateMinutes, 0),
        earlyLeaveMinutes: rs.reduce((a, r) => a + (r.earlyLeaveMinutes ?? 0), 0),
        overtimeHours: Math.round(rs.reduce((a, r) => a + r.overtimeMinutes, 0) / 6) / 10,
        leaveHours: Math.round(rs.reduce((a, r) => a + r.leaveMinutes, 0) / 6) / 10,
      }
    })
    const buf = await buildReportWorkbook({
      orgName,
      reportTitle: 'کارکرد (خلاصهٔ بازه)',
      rangeLabel: jalaliRangeLabel(from, to),
      actingUser,
      sheetName: 'خلاصه کارکرد',
      columns: [
        { key: 'code', fa: 'کد پرسنلی', width: 12 },
        { key: 'name', fa: 'نام و نام خانوادگی', width: 24 },
        { key: 'department', fa: 'دپارتمان', width: 16 },
        { key: 'presentDays', fa: 'روزهای حضور', width: 12, kind: 'number' },
        { key: 'absentDays', fa: 'روزهای غیبت', width: 12, kind: 'number' },
        { key: 'leaveDays', fa: 'روزهای مرخصی', width: 12, kind: 'number' },
        { key: 'workedHours', fa: 'ساعت کارکرد', width: 12, kind: 'number' },
        { key: 'lateMinutes', fa: 'دقیقه تأخیر', width: 12, kind: 'number' },
        { key: 'earlyLeaveMinutes', fa: 'دقیقه تعجیل', width: 12, kind: 'number' },
        { key: 'overtimeHours', fa: 'ساعت اضافه‌کاری', width: 13, kind: 'number' },
        { key: 'leaveHours', fa: 'ساعت مرخصی', width: 12, kind: 'number' },
      ],
      rows: summaryRows,
      statusOf: () => null,
      // v1.10.1 (§3): the summary report paints its meaningful cell — a person
      // with absence days gets the UI's ABSENT red on the غیبت cell, so the
      // legend sheet's colors actually appear in this workbook too.
      cellFill: (r, key) => (key === 'absentDays' && Number(r.absentDays) > 0 ? 'FFFDE5E5' : null),
      summaryRows: [
        // v1.10.1 (§3): Persian digits in every visible summary value
        { label: 'تعداد پرسنل', value: faDigits(String(persons.length)) },
        { label: 'مجموع ساعت کارکرد', value: faDigits(String(Math.round(summaryRows.reduce((s, r) => s + r.workedHours, 0) * 10) / 10)) },
      ],
      notes: [
        'سلول «روزهای غیبت» برای افراد دارای غیبت با رنگ قرمزِ وضعیت غیبت رنگ می‌شود (مطابق راهنمای رنگ‌ها).',
      ],
    })
    return xlsxResponse(buf, `hozorplus-report-${type}.xlsx`)
  })()
}
