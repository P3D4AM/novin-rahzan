import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { Prisma } from '@prisma/client'
import { parseLineJson } from '@/lib/payroll-run'
import type { PayLineItem } from '@/lib/payroll'
import { buildReportWorkbookObj, xlsxResponse } from '@/lib/report-export'
import { formatJalaliMarker } from '@/lib/time'

/**
 * v1.9.3 (§7.6/§8) / v1.10.0 (§8) — payroll Excel export (فیش/لیست حقوق).
 * GET ?runId=<id>                → the whole run as one Excel (list + payslips sheet)
 * GET ?runId=<id>&lineId=<id>    → a single employee's payslip sheet
 * Access: payroll.export permission (salary data never leaves the authorized circle).
 *
 * v1.10.0: the UNIFIED export standard (RTL, Jalali period, Persian status
 * labels, cell colors + legend) and APPROVED amendments as their own visible
 * columns/rows — never merged silently into frozen lines.
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requirePerm('payroll.export')
    const sp = req.nextUrl.searchParams
    const runId = sp.get('runId') || ''
    if (!runId) throw new ApiError(400, 'شناسه دوره الزامی است')
    const lineId = sp.get('lineId') || ''
    const run = await db.payrollRun.findUnique({
      where: { id: runId },
      include: {
        lines: {
          where: lineId ? { id: lineId } : undefined,
          include: { personnel: { select: { personnelCode: true, firstName: true, lastName: true, department: { select: { name: true } } } } },
          orderBy: { personnel: { personnelCode: 'asc' } },
        },
      },
    })
    if (!run) throw new ApiError(404, 'دوره یافت نشد')
    const amendments = await db.payrollAmendment.findMany({ where: { runId: run.id }, orderBy: { createdAt: 'asc' } })
    const amendByLine = new Map<string, typeof amendments>()
    for (const a of amendments) {
      const arr = amendByLine.get(a.sourceLineId) ?? []
      arr.push(a)
      amendByLine.set(a.sourceLineId, arr)
    }

    const org = await db.setting.findUnique({ where: { id: 'org_name' } })
    const orgName = org?.value ?? 'حضور+'
    const periodLabel = `دوره ${run.jYear}/${String(run.jMonth).padStart(2, '0')} (${formatJalaliMarker(run.periodStart, { fa: true })} تا ${formatJalaliMarker(run.periodEnd, { fa: true })})`
    const singlePayslip = !!lineId

    const buf = await buildPayrollWorkbook({
      orgName, periodLabel, actingUser: ctx.user.fullName, run, amendByLine, singlePayslip,
    })
    return xlsxResponse(buf, `hozorplus-payroll-${run.jYear}-${String(run.jMonth).padStart(2, '0')}.xlsx`) as NextResponse
  } catch (err) {
    return fail(err)
  }
}

type PayrollRunWithLines = Prisma.PayrollRunGetPayload<{
  include: { lines: { include: { personnel: { select: { personnelCode: true; firstName: true; lastName: true; department: { select: { name: true } } } } } } }
}>

async function buildPayrollWorkbook(input: {
  orgName: string
  periodLabel: string
  actingUser: string
  run: PayrollRunWithLines
  amendByLine: Map<string, Array<{ id: string; status: string; reason: string; oldNetPay: number; newNetPay: number; adjustmentsJson: string }>>
  singlePayslip: boolean
}): Promise<Buffer> {
  const { run } = input
  const pickAmendDelta = (lineId: string) => {
    const rows = input.amendByLine.get(lineId) ?? []
    return rows.filter((a) => a.status === 'APPROVED').reduce((s, a) => s + (a.newNetPay - a.oldNetPay), 0)
  }

  // ---- list rows (لیست حقوق) -------------------------------------------
  const listRows = run.lines.map((l) => {
    const earnings = parseLineJson<PayLineItem>(l.earningsJson)
    const pick = (key: string) => earnings.find((e) => e.key === key)?.amount ?? 0
    const warnings = (() => {
      try {
        return l.warningsJson ? (JSON.parse(l.warningsJson) as string[]).join(' | ') : ''
      } catch {
        return ''
      }
    })()
    const amends = input.amendByLine.get(l.id) ?? []
    return {
      code: l.personnel.personnelCode,
      name: `${l.personnel.firstName} ${l.personnel.lastName}`,
      department: l.personnel.department?.name ?? '-',
      presentDays: l.presentDays,
      absentDays: l.absentDays,
      leaveDaysAnnual: l.leaveDaysAnnual,
      leaveDaysSick: l.leaveDaysSick,
      leaveDaysUnpaid: l.leaveDaysUnpaid,
      missionDays: l.missionDays,
      lateMinutes: l.lateMinutes,
      earlyMinutes: l.earlyMinutes,
      overtimeMinutes: l.overtimeMinutes,
      holidayOvertimeMinutes: l.holidayOvertimeMinutes,
      nightMinutes: l.nightMinutes,
      baseWage: pick('base_wage'),
      housing: pick('housing'),
      food: pick('food'),
      childAllowance: pick('child_allowance'),
      baseSeniority: pick('base_seniority'),
      otNormal: pick('ot_normal'),
      otHoliday: pick('ot_holiday'),
      nightPremium: pick('night_premium'),
      grossEarnings: l.grossEarnings,
      totalDeductions: l.totalDeductions,
      netPay: l.netPay,
      // v1.10.0 (§3): amendments visible as their own column — never merged
      amendmentCount: amends.length,
      approvedAmendmentDelta: pickAmendDelta(l.id),
      effectiveNetPay: l.netPay + pickAmendDelta(l.id),
      adjusted: l.adjusted ? 'بله' : '—',
      warnings,
    }
  })

  const wb = await buildReportWorkbookObj({
    orgName: input.orgName,
    reportTitle: 'حقوق و دستمزد (لیست دوره)',
    rangeLabel: input.periodLabel,
    actingUser: input.actingUser,
    sheetName: 'لیست حقوق',
    columns: [
      { key: 'code', fa: 'کد پرسنلی', width: 12 },
      { key: 'name', fa: 'نام و نام خانوادگی', width: 24 },
      { key: 'department', fa: 'دپارتمان', width: 16 },
      { key: 'presentDays', fa: 'روز حضور', width: 10, kind: 'number' },
      { key: 'absentDays', fa: 'روز غیبت', width: 10, kind: 'number' },
      { key: 'leaveDaysAnnual', fa: 'مرخصی استحقاقی', width: 12, kind: 'number' },
      { key: 'leaveDaysSick', fa: 'مرخصی استعلاجی', width: 12, kind: 'number' },
      { key: 'leaveDaysUnpaid', fa: 'مرخصی بدون حقوق', width: 12, kind: 'number' },
      { key: 'missionDays', fa: 'روز مأموریت', width: 11, kind: 'number' },
      { key: 'lateMinutes', fa: 'دقیقه تأخیر', width: 11, kind: 'number' },
      { key: 'earlyMinutes', fa: 'دقیقه تعجیل', width: 11, kind: 'number' },
      { key: 'overtimeMinutes', fa: 'دقیقه اضافه‌کاری', width: 13, kind: 'number' },
      { key: 'holidayOvertimeMinutes', fa: 'دقیقه تعطیل‌کاری', width: 13, kind: 'number' },
      { key: 'nightMinutes', fa: 'دقیقه شب‌کاری', width: 12, kind: 'number' },
      { key: 'baseWage', fa: 'مزد پایه (ریال)', width: 16, kind: 'number' },
      { key: 'housing', fa: 'حق مسکن', width: 12, kind: 'number' },
      { key: 'food', fa: 'بن کارگری', width: 12, kind: 'number' },
      { key: 'childAllowance', fa: 'حق اولاد', width: 12, kind: 'number' },
      { key: 'baseSeniority', fa: 'پایه سنوات', width: 12, kind: 'number' },
      { key: 'otNormal', fa: 'اضافه‌کاری', width: 12, kind: 'number' },
      { key: 'otHoliday', fa: 'تعطیل‌کاری', width: 12, kind: 'number' },
      { key: 'nightPremium', fa: 'شب‌کاری', width: 12, kind: 'number' },
      { key: 'grossEarnings', fa: 'جمع مزایا (ریال)', width: 15, kind: 'number' },
      { key: 'totalDeductions', fa: 'جمع کسور (ریال)', width: 15, kind: 'number' },
      { key: 'netPay', fa: 'خالص فیش (ریال)', width: 15, kind: 'number' },
      { key: 'amendmentCount', fa: 'تعداد اصلاحیه', width: 12, kind: 'number' },
      { key: 'approvedAmendmentDelta', fa: 'اثر اصلاحیه‌های تأییدشده (ریال)', width: 18, kind: 'number' },
      { key: 'effectiveNetPay', fa: 'خالص مؤثر (ریال)', width: 15, kind: 'number' },
      { key: 'adjusted', fa: 'اصلاح‌شده', width: 10 },
      { key: 'warnings', fa: 'هشدارها', width: 30 },
    ],
    rows: listRows,
    statusOf: () => null,
    summaryRows: [
      { label: 'وضعیت دوره', value: run.status === 'FINALIZED' ? 'نهایی‌شده' : 'پیش‌نهایی' },
      { label: 'تعداد فیش', value: String(run.lines.length) },
      { label: 'جمع خالص فیش‌ها (ریال)', value: String(run.lines.reduce((s, l) => s + l.netPay, 0)) },
      { label: 'جمع خالص مؤثر با اصلاحیه‌ها (ریال)', value: String(listRows.reduce((s, r) => s + r.effectiveNetPay, 0)) },
    ],
    notes: [
      'ستون «اثر اصلاحیه» فقط اصلاحیه‌های تأییدشده را می‌شمارد؛ فیش اصلی نهایی‌شده هرگز بازنویسی نمی‌شود.',
    ],
  })

  // ---- payslip sheets (فیش) — appended to the SAME standardized workbook ----
  for (const l of run.lines) {
    const earnings = parseLineJson<PayLineItem>(l.earningsJson)
    const deductions = parseLineJson<PayLineItem>(l.deductionsJson)
    const amends = input.amendByLine.get(l.id) ?? []
    const ws = wb.addWorksheet(`فیش ${l.personnel.personnelCode}`.slice(0, 31), { views: [{ rightToLeft: true }] })
    ws.columns = [
      { header: 'شرح', key: 'label', width: 46 },
      { header: 'فرمول/توضیح', key: 'formula', width: 60 },
      { header: 'مبلغ (ریال)', key: 'amount', width: 18 },
    ]
    const headRow = ws.getRow(1)
    headRow.values = ['شرح', 'فرمول/توضیح', 'مبلغ (ریال)']
    for (let i = 1; i <= 3; i++) {
      const c = headRow.getCell(i)
      c.font = { name: 'Vazirmatn', bold: true, color: { argb: 'FFFFFFFF' } }
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }
      c.alignment = { horizontal: 'center' }
    }
    const addLine = (label: string, formula: string, amount: number | string, opts?: { bold?: boolean; fill?: string }) => {
      const r = ws.addRow({ label, formula, amount })
      for (let i = 1; i <= 3; i++) {
        const c = r.getCell(i)
        c.font = { name: 'Vazirmatn', size: 10, bold: !!opts?.bold }
        c.alignment = { horizontal: i === 3 ? 'center' : 'right' }
        if (opts?.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } }
      }
    }
    addLine(input.orgName, '', '', { bold: true, fill: 'FF0F766E' })
    addLine('فیش حقوقی', input.periodLabel, '', { bold: true })
    addLine('کارمند', `${l.personnel.firstName} ${l.personnel.lastName}`, l.personnel.personnelCode)
    addLine('مزایا', '', '', { bold: true, fill: 'FFE8F5EC' })
    for (const e of earnings) addLine(e.label, e.formula, e.amount)
    addLine('جمع مزایا', '', l.grossEarnings, { bold: true })
    addLine('کسورات', '', '', { bold: true, fill: 'FFFDE5E5' })
    for (const d of deductions) addLine(d.label, d.formula, d.amount)
    addLine('جمع کسورات', '', l.totalDeductions, { bold: true })
    addLine('خالص پرداختی فیش', 'جمع مزایا − جمع کسورات', l.netPay, { bold: true, fill: 'FFE8F5EC' })
    // v1.10.0 (§3): amendments listed explicitly on the payslip (old→new)
    for (const a of amends) {
      const rows = JSON.parse(a.adjustmentsJson || '[]') as Array<{ label?: string; kind?: string; amount?: number }>
      addLine(`اصلاحیه (${a.status === 'APPROVED' ? 'تأییدشده' : 'پیش‌نویس'})`, a.reason, '', { bold: true, fill: 'FFF9DFF5' })
      for (const r of rows) addLine(`   ${r.label ?? ''}`, r.kind === 'deduction' ? 'کسور اصلاحیه' : 'مزایای اصلاحیه', r.amount ?? 0)
      addLine('   خالص پس از این اصلاحیه', `از ${a.oldNetPay.toLocaleString('fa-IR')} به ${a.newNetPay.toLocaleString('fa-IR')}`, a.newNetPay)
    }
    if (l.adjusted) addLine('یادداشت', `اصلاح پیش‌نهایی توسط ${l.adjustedBy ?? '—'}: ${l.adjustmentReason ?? ''}`, '')
    const warnings = (() => {
      try {
        return l.warningsJson ? (JSON.parse(l.warningsJson) as string[]).join(' | ') : ''
      } catch {
        return ''
      }
    })()
    if (warnings) addLine('هشدارها', warnings, '')
  }
  const out = await wb.xlsx.writeBuffer()
  return Buffer.from(out)
}
