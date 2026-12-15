/**
 * v1.10.1 (final-audit §11-D4): the payroll Excel workbook builder, EXTRACTED
 * from the API route into a lib so the content suite (scripts/test-day-status
 * section [D]) can drive the REAL builder — an export that only the route
 * could execute was untestable (the section existed in the header comment
 * since v1.10.0 but asserted nothing).
 *
 * Contract unchanged: the UNIFIED export standard (RTL, Vazirmatn, Persian
 * labels + digits, legend sheet), APPROVED amendments as their own columns
 * and payslip rows, the EFFECTIVE net on both the list sheet and every
 * payslip, and an HONEST scope-limited note when the export was bounded.
 */
import { Prisma } from '@prisma/client'
import { parseLineJson } from '@/lib/payroll-run'
import type { PayLineItem } from '@/lib/payroll'
import { buildReportWorkbookObj } from '@/lib/report-export'
import { faDigits } from '@/lib/jalali'

export interface PayrollAmendRow {
  id: string
  status: string
  reason: string
  oldNetPay: number
  newNetPay: number
  adjustmentsJson: string
}

export type PayrollRunWithLines = Prisma.PayrollRunGetPayload<{
  include: { lines: { include: { personnel: { select: { personnelCode: true; firstName: true; lastName: true; department: { select: { name: true } } } } } } }
}>

export async function buildPayrollWorkbook(input: {
  orgName: string
  periodLabel: string
  actingUser: string
  run: PayrollRunWithLines
  amendByLine: Map<string, Array<{ id: string; status: string; reason: string; oldNetPay: number; newNetPay: number; adjustmentsJson: string }>>
  singlePayslip: boolean
  scopeLimited: boolean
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
      // v1.10.1 (§3): Persian digits in every visible summary value
      { label: 'تعداد فیش', value: faDigits(String(run.lines.length)) },
      { label: 'جمع خالص فیش‌ها (ریال)', value: faDigits(String(run.lines.reduce((s, l) => s + l.netPay, 0))) },
      { label: 'جمع خالص مؤثر با اصلاحیه‌ها (ریال)', value: faDigits(String(listRows.reduce((s, r) => s + r.effectiveNetPay, 0))) },
    ],
    notes: [
      'ستون «اثر اصلاحیه» فقط اصلاحیه‌های تأییدشده را می‌شمارد؛ فیش اصلی نهایی‌شده هرگز بازنویسی نمی‌شود.',
      // v1.10.1 (§6): an HONEST in-file marker when the export is scope-limited
      ...(input.scopeLimited ? ['خروجی بر اساس دامنهٔ دسترسی شما محدود شده است.'] : []),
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
    // v1.10.1 (final-audit §9): the payslip itself now carries the EFFECTIVE
    // net (frozen + approved amendments) — not only the list sheet.
    const approvedDelta = (input.amendByLine.get(l.id) ?? []).filter((a) => a.status === 'APPROVED').reduce((s, a) => s + (a.newNetPay - a.oldNetPay), 0)
    if (approvedDelta !== 0) {
      addLine('خالص مؤثر (با اصلاحیه‌های تأییدشده)', 'اثر جمع اصلاحیه‌های تأییدشده', l.netPay + approvedDelta, { bold: true, fill: 'FFDCFCE7' })
    }
    // v1.10.0 (§3): amendments listed explicitly on the payslip (old→new)
    for (const a of amends) {
      const rows = JSON.parse(a.adjustmentsJson || '[]') as Array<{ label?: string; kind?: string; amount?: number }>
      addLine(`اصلاحیه (${a.status === 'APPROVED' ? 'تأییدشده' : 'پیش‌نویس'})`, a.reason, '', { bold: true, fill: 'FFF9DFF5' })
      for (const r of rows) addLine(`   ${r.label ?? ''}`, r.kind === 'deduction' ? 'کسور اصلاحیه' : 'مزایای اصلاحیه', r.amount ?? 0)
      addLine('   خالص پس از این اصلاحیه', `از ${faDigits(a.oldNetPay.toLocaleString('fa-IR'))} به ${faDigits(a.newNetPay.toLocaleString('fa-IR'))}`, a.newNetPay)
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
