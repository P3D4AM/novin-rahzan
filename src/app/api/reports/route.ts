import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'

import { parseDayParam, tehranDayRangeInstantWindow, markerKey } from '@/lib/time'

export async function GET(req: NextRequest) {
  try {
    await requireRole('EMPLOYEE')
    const sp = req.nextUrl.searchParams
    const type = sp.get('type') || 'daily'
    // v1.6.0 (phase 1 stage 3): from/to are DATE-ONLY business days → markers
    const from = parseDayParam(sp.get('from'))
    const to = parseDayParam(sp.get('to'))
    const departmentId = sp.get('departmentId') || ''
    if (!from || !to) throw new ApiError(400, 'بازه تاریخ نامعتبر')

    const personWhere: Record<string, unknown> = {}
    if (departmentId) personWhere.departmentId = departmentId
    const persons = await db.personnel.findMany({
      where: { status: 'ACTIVE', ...personWhere },
      include: { department: { select: { name: true } }, jobTitle: { select: { name: true } } },
      orderBy: { personnelCode: 'asc' },
    })
    const personIds = persons.map((p) => p.id)

    const records = await db.dailyAttendance.findMany({
      where: { personId: { in: personIds }, date: { gte: from, lte: to } },
      include: { shift: { select: { name: true } }, leaveType: { select: { name: true } } },
      orderBy: { date: 'asc' },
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

    // v1.9.3: type=attendance exports its OWN punch-level workbook inside
    // its branch below — the early return here must not swallow it.
    if (sp.get('export') === 'xlsx' && type !== 'attendance') {
      return exportXlsx(type, persons, byPerson, overtimeReqs, from, to)
    }

    // summary per person
    const summary = persons.map((p) => {
      const rs = byPerson.get(p.id) ?? []
      const present = rs.filter((r) => r.status === 'PRESENT' || r.status === 'INCOMPLETE').length
      const absent = rs.filter((r) => r.status === 'ABSENT').length
      const leave = rs.filter((r) => r.status === 'LEAVE').length
      const worked = rs.reduce((a, r) => a + r.workedMinutes, 0)
      const late = rs.reduce((a, r) => a + r.lateMinutes, 0)
      const ot = rs.reduce((a, r) => a + r.overtimeMinutes, 0)
      const leaveMin = rs.reduce((a, r) => a + r.leaveMinutes, 0)
      const otApproved = overtimeReqs.filter((o) => o.personId === p.id).reduce((a, o) => a + o.minutes, 0)
      return {
        personId: p.id, code: p.personnelCode, name: `${p.firstName} ${p.lastName}`,
        department: p.department?.name ?? '-', jobTitle: p.jobTitle?.name ?? '-',
        present, absent, leave, workedMinutes: worked, lateMinutes: late, overtimeMinutes: ot, leaveMinutes: leaveMin, otApproved,
      }
    })

    const daily = records.map((r) => {
      const p = persons.find((x) => x.id === r.personId)!
      return {
        date: r.date, personId: r.personId, code: p.personnelCode, name: `${p.firstName} ${p.lastName}`,
        department: p.department?.name ?? '-', shift: r.shift?.name ?? '-', status: r.status,
        firstIn: r.firstIn, lastOut: r.lastOut, workedMinutes: r.workedMinutes, lateMinutes: r.lateMinutes,
        earlyLeaveMinutes: r.earlyLeaveMinutes, overtimeMinutes: r.overtimeMinutes, leaveMinutes: r.leaveMinutes,
        leaveType: r.leaveType?.name ?? null,
      }
    })

    // v1.9.3 (8): PUNCH-LEVEL report — every punch with its effective
    // direction + source, grouped per person-day, plus review flags.
    if (type === 'attendance') {
      const q = sp.get('q')?.trim() || ''
      let scope = persons
      if (q) {
        const needle = q.toLowerCase()
        scope = persons.filter(
          (p) =>
            `${p.firstName} ${p.lastName}`.toLowerCase().includes(needle) ||
            p.personnelCode.toLowerCase().includes(needle),
        )
      }
      const scopeIds = scope.map((p) => p.id)
      const punchWin = tehranDayRangeInstantWindow(from, to)
      const punches = scopeIds.length
        ? await db.punchRecord.findMany({
            where: { personId: { in: scopeIds }, timestamp: punchWin },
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
      if (sp.get('export') === 'xlsx') {
        return exportAttendanceXlsx(attendanceRows, from, to)
      }
      return NextResponse.json({ type, from, to, rows: attendanceRows, summary })
    }

    // v1.9.3 (8): PAYROLL report — per-run lines + comparison with the
    // previous period. ADMIN ONLY (salary data never reaches lower roles).
    if (type === 'payroll') {
      const user = await requireRole('ADMIN')
      const runId = sp.get('runId') || ''
      const run = runId
        ? await db.payrollRun.findUnique({ where: { id: runId } })
        : await db.payrollRun.findFirst({ orderBy: [{ jYear: 'desc' }, { jMonth: 'desc' }] })
      if (!run) return NextResponse.json({ type, run: null, lines: [], previous: null })
      const lines = await db.payrollLine.findMany({
        where: { runId: run.id },
        include: { personnel: { select: { personnelCode: true, firstName: true, lastName: true, department: { select: { name: true } } } } },
        orderBy: { personnel: { personnelCode: 'asc' } },
      })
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
        return {
          lineId: l.id, personId: l.personnelId, code: l.personnel.personnelCode,
          name: `${l.personnel.firstName} ${l.personnel.lastName}`,
          department: l.personnel.department?.name ?? '-',
          presentDays: l.presentDays, absentDays: l.absentDays,
          leaveDaysAnnual: l.leaveDaysAnnual, leaveDaysSick: l.leaveDaysSick,
          overtimeMinutes: l.overtimeMinutes + l.holidayOvertimeMinutes, nightMinutes: l.nightMinutes,
          grossEarnings: l.grossEarnings, totalDeductions: l.totalDeductions, netPay: l.netPay,
          adjusted: l.adjusted, amended: !!l.amendedFromLineId,
          prevNetPay: prev?.netPay ?? null,
          delta: prev ? l.netPay - prev.netPay : null,
        }
      })
      void user
      return NextResponse.json({
        type, run: { id: run.id, jYear: run.jYear, jMonth: run.jMonth, status: run.status, finalizedAt: run.finalizedAt },
        lines: rows,
        totals: {
          gross: rows.reduce((s, r) => s + r.grossEarnings, 0),
          deductions: rows.reduce((s, r) => s + r.totalDeductions, 0),
          net: rows.reduce((s, r) => s + r.netPay, 0),
          prevNet: prevRun ? prevLines.reduce((s, l) => s + l.netPay, 0) : null,
        },
      })
    }

    return NextResponse.json({ type, from, to, summary, daily })
  } catch (err) {
    return fail(err)
  }
}

/** v1.9.3 (8): attendance (punch-level) Excel export with company header. */
function exportAttendanceXlsx(
  rows: Array<Record<string, unknown>>,
  from: Date,
  to: Date,
) {
  return (async () => {
    const XLSX = await import('xlsx')
    const org = await db.setting.findUnique({ where: { id: 'org_name' } })
    const header = [
      { 'گزارش تردد': org?.value ?? 'HozorPlus', 'تاریخ تولید': new Date().toLocaleString('fa-IR') },
      { 'بازه': `${from.toISOString().slice(0, 10)} تا ${to.toISOString().slice(0, 10)}`, 'تعداد ردیف‌ها': rows.length },
      {},
    ]
    const body = rows.map((r) => ({
      'تاریخ': String(r.date).slice(0, 10),
      'کد پرسنلی': r.code,
      'نام و نام خانوادگی': r.name,
      'دپارتمان': r.department,
      'شیفت': r.shift,
      'وضعیت': r.status,
      'اولین ورود': r.firstIn ? new Date(String(r.firstIn)).toISOString().slice(11, 16) : '-',
      'آخرین خروج': r.lastOut ? new Date(String(r.lastOut)).toISOString().slice(11, 16) : '-',
      'ساعت کارکرد': Math.round(Number(r.workedMinutes) / 6) / 10,
      'دقیقه تأخیر': r.lateMinutes,
      'دقیقه تعجیل': r.earlyLeaveMinutes,
      'ساعت اضافه‌کاری': Math.round(Number(r.overtimeMinutes) / 6) / 10,
      'ساعت مرخصی': Math.round(Number(r.leaveMinutes) / 6) / 10,
      'ساعت مأموریت': Math.round(Number(r.missionMinutes) / 6) / 10,
      'بازبینی': r.reviewStatus === 'NEEDED' ? 'نیازمند بازبینی' : r.reviewStatus === 'RESOLVED' ? 'بازبینی شده' : '',
      'تعداد تردد': Array.isArray(r.punches) ? r.punches.length : 0,
    }))
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.json_to_sheet([...header, ...body])
    XLSX.utils.book_append_sheet(wb, ws, 'گزارش تردد')
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    const res = new NextResponse(new Uint8Array(buf))
    res.headers.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.headers.set('Content-Disposition', 'attachment; filename="hozorplus-report-attendance.xlsx"')
    return res
  })()
}

function exportXlsx(type: string, persons: unknown[], byPerson: Map<string, unknown[]>, otReqs: unknown[], from: Date, to: Date) {
  // dynamic import to avoid bundling xlsx in every request
  return (async () => {
    const XLSX = await import('xlsx')
    const data: Record<string, unknown>[] = []
    const summaryRows = (persons as Array<{ personnelCode: string; firstName: string; lastName: string; department?: { name: string }; id: string }>).map((p) => {
      const rs = (byPerson.get(p.id) ?? []) as Array<{ status: string; workedMinutes: number; lateMinutes: number; overtimeMinutes: number; leaveMinutes: number }>
      return {
        'کد پرسنلی': p.personnelCode,
        'نام و نام خانوادگی': `${p.firstName} ${p.lastName}`,
        'دپارتمان': p.department?.name ?? '-',
        'روزهای حضور': rs.filter((r) => r.status === 'PRESENT' || r.status === 'INCOMPLETE').length,
        'روزهای غیبت': rs.filter((r) => r.status === 'ABSENT').length,
        'روزهای مرخصی': rs.filter((r) => r.status === 'LEAVE').length,
        'ساعت کارکرد': Math.round(rs.reduce((a, r) => a + r.workedMinutes, 0) / 6) / 10,
        'دقیقه تأخیر': rs.reduce((a, r) => a + r.lateMinutes, 0),
        'ساعت اضافه‌کاری': Math.round(rs.reduce((a, r) => a + r.overtimeMinutes, 0) / 6) / 10,
        'ساعت مرخصی': Math.round(rs.reduce((a, r) => a + r.leaveMinutes, 0) / 6) / 10,
      }
    })
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.json_to_sheet(summaryRows)
    XLSX.utils.book_append_sheet(wb, ws, 'خلاصه ماهانه')
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    // Uint8Array copy — BodyInit-compatible under the DOM typings
    const res = new NextResponse(new Uint8Array(buf))
    res.headers.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.headers.set('Content-Disposition', `attachment; filename="hozorplus-report-${type}.xlsx"`)
    return res
  })()
}


