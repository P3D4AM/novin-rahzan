import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { parseLineJson } from '@/lib/payroll-run'
import type { PayLineItem } from '@/lib/payroll'

/**
 * v1.9.3 (§7.6/§8) — payroll Excel export (فیش/لیست حقوق).
 * GET ?runId=<id>                → the whole run as one Excel (list + payslips sheet)
 * GET ?runId=<id>&lineId=<id>    → a single employee's payslip sheet
 * Access: ADMIN only (payroll data never leaves the authorized circle).
 */
export async function GET(req: NextRequest) {
  try {
    await requireRole('ADMIN')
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

    const org = await db.setting.findUnique({ where: { id: 'org_name' } })
    const orgName = org?.value ?? ''

    const XLSX = await import('xlsx')
    const wb = XLSX.utils.book_new()

    // ---- sheet 1: the list (لیست حقوق) --------------------------------
    const listRows = run.lines.map((l) => {
      const earnings = parseLineJson<PayLineItem>(l.earningsJson)
      const deductions = parseLineJson<PayLineItem>(l.deductionsJson)
      const pick = (key: string) => earnings.find((e) => e.key === key)?.amount ?? 0
      const warnings = (() => {
        try {
          return l.warningsJson ? (JSON.parse(l.warningsJson) as string[]).join(' | ') : ''
        } catch {
          return ''
        }
      })()
      return {
        'کد پرسنلی': l.personnel.personnelCode,
        'نام و نام خانوادگی': `${l.personnel.firstName} ${l.personnel.lastName}`,
        'دپارتمان': l.personnel.department?.name ?? '-',
        'روز حضور': l.presentDays,
        'روز غیبت': l.absentDays,
        'روز مرخصی استحقاقی': l.leaveDaysAnnual,
        'روز مرخصی استعلاجی': l.leaveDaysSick,
        'روز مرخصی بدون حقوق': l.leaveDaysUnpaid,
        'روز مأموریت': l.missionDays,
        'دقیقه تأخیر': l.lateMinutes,
        'دقیقه تعجیل': l.earlyMinutes,
        'دقیقه اضافه‌کاری': l.overtimeMinutes,
        'دقیقه تعطیل‌کاری': l.holidayOvertimeMinutes,
        'دقیقه شب‌کاری': l.nightMinutes,
        'مزد پایه (ریال)': pick('base_wage'),
        'حق مسکن': pick('housing'),
        'بن کارگری': pick('food'),
        'حق اولاد': pick('child_allowance'),
        'پایه سنوات': pick('base_seniority'),
        'اضافه‌کاری': pick('ot_normal'),
        'تعطیل‌کاری': pick('ot_holiday'),
        'شب‌کاری': pick('night_premium'),
        'جمع مزایا (ریال)': l.grossEarnings,
        'جمع کسور (ریال)': l.totalDeductions,
        'خالص پرداختی (ریال)': l.netPay,
        'اصلاح شده': l.adjusted ? 'بله' : '',
        'هشدارها': warnings,
      }
    })
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(listRows), 'لیست حقوق')

    // ---- sheet 2+: per-line payslips (فیش) ------------------------------
    for (const l of run.lines) {
      const earnings = parseLineJson<PayLineItem>(l.earningsJson)
      const deductions = parseLineJson<PayLineItem>(l.deductionsJson)
      const slip: Record<string, unknown>[] = [
        { 'فیش حقوقی': orgName || 'HozorPlus', 'دوره': `${run.jYear}/${String(run.jMonth).padStart(2, '0')}` },
        { 'کارمند': `${l.personnel.firstName} ${l.personnel.lastName}`, 'کد پرسنلی': l.personnel.personnelCode },
        {},
        { 'شرح': 'مزایا', 'فرمول': '', 'مبلغ (ریال)': '' },
        ...earnings.map((e) => ({ 'شرح': e.label, 'فرمول': e.formula, 'مبلغ (ریال)': e.amount })),
        { 'شرح': 'جمع مزایا', 'فرمول': '', 'مبلغ (ریال)': l.grossEarnings },
        {},
        { 'شرح': 'کسورات', 'فرمول': '', 'مبلغ (ریال)': '' },
        ...deductions.map((d) => ({ 'شرح': d.label, 'فرمول': d.formula, 'مبلغ (ریال)': d.amount })),
        { 'شرح': 'جمع کسورات', 'فرمول': '', 'مبلغ (ریال)': l.totalDeductions },
        {},
        { 'شرح': 'خالص پرداختی', 'فرمول': 'جمع مزایا − جمع کسورات', 'مبلغ (ریال)': l.netPay },
      ]
      const safe = `${l.personnel.personnelCode}`.replace(/[\\/?*[\]:]/g, '-')
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(slip), `فیش ${safe}`.slice(0, 31))
    }

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    const res = new NextResponse(new Uint8Array(buf))
    res.headers.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.headers.set('Content-Disposition', `attachment; filename="hozorplus-payroll-${run.jYear}-${String(run.jMonth).padStart(2, '0')}.xlsx"`)
    return res
  } catch (err) {
    return fail(err)
  }
}
