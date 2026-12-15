import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm, resolveScope } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { xlsxResponse } from '@/lib/report-export'
import { formatJalaliMarker } from '@/lib/time'
import { faDigits } from '@/lib/jalali'
import { buildPayrollWorkbook, type PayrollAmendRow } from '@/lib/payroll-export'

/**
 * v1.9.3 (§7.6/§8) / v1.10.0 (§8) — payroll Excel export (فیش/لیست حقوق).
 * GET ?runId=<id>                → the whole run as one Excel (list + payslips sheet)
 * GET ?runId=<id>&lineId=<id>    → a single employee's payslip sheet
 * Access: payroll.export permission (salary data never leaves the authorized circle).
 *
 * v1.10.0: the UNIFIED export standard (RTL, Jalali period, Persian status
 * labels, cell colors + legend) and APPROVED amendments as their own visible
 * columns/rows — never merged silently into frozen lines.
 *
 * v1.10.1 (final-audit §6/§3): ORG SCOPE enforced — a scoped exporter only
 * receives their subset's lines/payslips (an out-of-scope lineId answers 404,
 * indistinguishable from missing). Persian digits everywhere the eye lands
 * (period label, payslip lines) — no Latin-digit leaks in Persian output.
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requirePerm('payroll.export')
    const scope = await resolveScope(ctx)
    const sp = req.nextUrl.searchParams
    const runId = sp.get('runId') || ''
    if (!runId) throw new ApiError(400, 'شناسه دوره الزامی است')
    const lineId = sp.get('lineId') || ''
    const run = await db.payrollRun.findUnique({
      where: { id: runId },
      include: {
        lines: {
          where: lineId ? { id: lineId } : undefined,
          include: { personnel: { select: { id: true, personnelCode: true, firstName: true, lastName: true, department: { select: { name: true } } } } },
          orderBy: { personnel: { personnelCode: 'asc' } },
        },
      },
    })
    if (!run) throw new ApiError(404, 'دوره یافت نشد')
    // v1.10.1 (§6): scope-bounded line set — out-of-scope lines are dropped,
    // an explicitly-requested out-of-scope lineId answers 404 (never a leak).
    let lines = run.lines
    if (!scope.all) {
      lines = lines.filter((l) => scope.ids.has(l.personnel.id))
      if (lineId && !lines.length) throw new ApiError(404, 'فیش یافت نشد')
      if (!lines.length) throw new ApiError(404, 'دوره یافت نشد')
    }
    const scopedRun = { ...run, lines }
    const amendments = (await db.payrollAmendment.findMany({ where: { runId: run.id }, orderBy: { createdAt: 'asc' } }))
      .filter((a) => scope.all || scope.ids.has(a.personnelId))
    const amendByLine = new Map<string, Array<PayrollAmendRow>>()
    for (const a of amendments) {
      const arr = amendByLine.get(a.sourceLineId) ?? []
      arr.push(a)
      amendByLine.set(a.sourceLineId, arr)
    }

    const org = await db.setting.findUnique({ where: { id: 'org_name' } })
    const orgName = org?.value ?? 'حضور+'
    // v1.10.1 (§3): Persian digits in the period label (was "دوره 1405/09")
    const periodLabel = `دوره ${faDigits(run.jYear)}/${faDigits(String(run.jMonth).padStart(2, '0'))} (${formatJalaliMarker(run.periodStart, { fa: true })} تا ${formatJalaliMarker(run.periodEnd, { fa: true })})`
    const singlePayslip = !!lineId

    const buf = await buildPayrollWorkbook({
      orgName, periodLabel, actingUser: ctx.user.fullName, run: scopedRun, amendByLine, singlePayslip, scopeLimited: !scope.all,
    })
    return xlsxResponse(buf, `hozorplus-payroll-${run.jYear}-${String(run.jMonth).padStart(2, '0')}.xlsx`) as NextResponse
  } catch (err) {
    return fail(err)
  }
}


