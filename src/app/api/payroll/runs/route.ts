import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireRole, ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { computePayrollRun, parseLineJson, type RunComputationResult } from '@/lib/payroll-run'
import type { PayLineItem } from '@/lib/payroll'

/**
 * v1.9.3 (§7.5–7.7) — payroll runs (دوره‌های حقوق).
 *
 * GET                  → list runs (with line counts + sums)
 * GET  ?id=<runId>     → run + full lines (payslip data)
 * POST { jYear, jMonth }                    → create/recompute a DRAFT run
 * PUT  { id, action: 'finalize' }           → lock the period (audit)
 * PUT  { action: 'adjust', lineId, kind, key, label, amount, reason }
 *      → add a manual correction line-item to a DRAFT or FINALIZED run's line
 *        (recorded: adjusted/adjustmentReason/adjustedBy/adjustedAt + audit)
 * PUT  { action: 'amend', lineId }          → recompute one FINALIZED line as
 *        an amendment line (amendedFromLineId) with current rules/profile
 */
export async function GET(req: NextRequest) {
  try {
    await requireRole('ADMIN')
    const id = req.nextUrl.searchParams.get('id') || ''
    if (id) {
      const run = await db.payrollRun.findUnique({
        where: { id },
        include: {
          lines: {
            include: { personnel: { select: { id: true, firstName: true, lastName: true, personnelCode: true, department: { select: { name: true } } } } },
            orderBy: { personnel: { personnelCode: 'asc' } },
          },
        },
      })
      if (!run) throw new ApiError(404, 'دوره یافت نشد')
      return NextResponse.json({ run })
    }
    const runs = await db.payrollRun.findMany({
      orderBy: [{ jYear: 'desc' }, { jMonth: 'desc' }],
      include: { lines: { select: { netPay: true, grossEarnings: true, totalDeductions: true, adjusted: true } } },
    })
    return NextResponse.json({
      runs: runs.map((r) => ({
        id: r.id,
        jYear: r.jYear,
        jMonth: r.jMonth,
        title: r.title,
        status: r.status,
        periodStart: r.periodStart,
        periodEnd: r.periodEnd,
        finalizedAt: r.finalizedAt,
        finalizedBy: r.finalizedBy,
        lineCount: r.lines.length,
        totalGross: r.lines.reduce((s, l) => s + l.grossEarnings, 0),
        totalDeductions: r.lines.reduce((s, l) => s + l.totalDeductions, 0),
        totalNet: r.lines.reduce((s, l) => s + l.netPay, 0),
        adjustedCount: r.lines.filter((l) => l.adjusted).length,
      })),
    })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const b = await req.json()
    const jYear = Number(b.jYear)
    const jMonth = Number(b.jMonth)
    if (!Number.isInteger(jYear) || jYear < 1300 || jYear > 1500 || !Number.isInteger(jMonth) || jMonth < 1 || jMonth > 12) {
      throw new ApiError(400, 'سال و ماه شمسی نامعتبر است')
    }
    let result: RunComputationResult
    try {
      result = await computePayrollRun({ jYear, jMonth })
    } catch (e) {
      throw new ApiError(400, e instanceof Error ? e.message : 'محاسبه دوره ناموفق بود')
    }
    await db.auditLog.create({
      data: { userId: user.id, action: 'PAYROLL_RUN_COMPUTE', entity: 'PayrollRun', entityId: result.runId, details: JSON.stringify({ jYear, jMonth, lines: result.lines }) },
    })
    return NextResponse.json(result)
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const b = await req.json()

    if (b.action === 'finalize') {
      if (!b.id) throw new ApiError(400, 'شناسه دوره الزامی است')
      const run = await db.payrollRun.findUnique({ where: { id: b.id }, include: { lines: { select: { id: true } } } })
      if (!run) throw new ApiError(404, 'دوره یافت نشد')
      if (run.status === 'FINALIZED') throw new ApiError(400, 'این دوره قبلاً نهایی شده است')
      if (run.lines.length === 0) throw new ApiError(400, 'دوره بدون فیش قابل نهایی‌سازی نیست')
      const updated = await db.payrollRun.update({
        where: { id: b.id },
        data: { status: 'FINALIZED', finalizedAt: new Date(), finalizedBy: user.username },
      })
      await db.auditLog.create({
        data: { userId: user.id, action: 'PAYROLL_RUN_FINALIZE', entity: 'PayrollRun', entityId: b.id, details: JSON.stringify({ lines: run.lines.length }) },
      })
      return NextResponse.json({ run: updated })
    }

    if (b.action === 'adjust') {
      if (!b.lineId) throw new ApiError(400, 'شناسه فیش الزامی است')
      if (!b.reason || !String(b.reason).trim()) throw new ApiError(400, 'ثبت دلیل اصلاح الزامی است')
      const amount = Number(b.amount)
      if (!Number.isFinite(amount) || amount <= 0) throw new ApiError(400, 'مبلغ اصلاح باید عدد مثبت باشد')
      const kind = b.kind === 'deduction' ? 'deduction' : 'earning'
      if (!b.key || !b.label) throw new ApiError(400, 'کلید و عنوان ردیف اصلاح الزامی است')
      const line = await db.payrollLine.findUnique({ where: { id: b.lineId } })
      if (!line) throw new ApiError(404, 'فیش یافت نشد')
      const item: PayLineItem = {
        key: String(b.key),
        label: String(b.label),
        formula: `اصلاح دستی توسط ${user.username}: ${String(b.reason).trim()}`,
        amount: Math.round(amount),
        insuranceSubject: false,
        taxSubject: false,
        source: 'manual-adjustment',
      }
      const earnings = parseLineJson<PayLineItem>(line.earningsJson)
      const deductions = parseLineJson<PayLineItem>(line.deductionsJson)
      if (kind === 'earning') earnings.push(item)
      else deductions.push(item)
      const gross = earnings.reduce((s, e) => s + e.amount, 0)
      const ded = deductions.reduce((s, e) => s + e.amount, 0)
      const updated = await db.payrollLine.update({
        where: { id: b.lineId },
        data: {
          earningsJson: JSON.stringify(earnings),
          deductionsJson: JSON.stringify(deductions),
          grossEarnings: gross,
          totalDeductions: ded,
          netPay: gross - ded,
          adjusted: true,
          adjustmentReason: String(b.reason).trim(),
          adjustedBy: user.username,
          adjustedAt: new Date(),
        },
      })
      await db.auditLog.create({
        data: { userId: user.id, action: 'PAYROLL_LINE_ADJUST', entity: 'PayrollLine', entityId: b.lineId, details: JSON.stringify({ kind, key: b.key, amount, reason: b.reason }) },
      })
      return NextResponse.json({ line: updated })
    }

    if (b.action === 'amend') {
      if (!b.lineId) throw new ApiError(400, 'شناسه فیش الزامی است')
      const orig = await db.payrollLine.findUnique({ where: { id: b.lineId } })
      if (!orig) throw new ApiError(404, 'فیش یافت نشد')
      const run = await db.payrollRun.findUnique({ where: { id: orig.runId } })
      if (!run || run.status !== 'FINALIZED') throw new ApiError(400, 'اصلاحیه فقط برای دورهٔ نهایی‌شده معنا دارد')
      // recompute from CURRENT rules/profile/settings as an amendment copy
      const { computePayrollRun: recompute } = await import('@/lib/payroll-run')
      // recompute creates fresh lines for a DRAFT run; for amendments we clone
      // the original inputs and rebuild a single line via the same engine:
      const { collectAggregates, readApprovedYearRules, readPayrollSettings, profileToLite } = await import('@/lib/payroll-run')
      const profiles = await db.salaryProfile.findMany({ where: { personnelId: orig.personnelId }, orderBy: { effectiveFrom: 'asc' } })
      const { resolveProfileAt } = await import('@/lib/payroll')
      const profile = resolveProfileAt(profiles, run.periodStart)
      if (!profile) throw new ApiError(400, 'پروفایل حقوقی این پرسنل یافت نشد')
      const { aggregates, reviewPendingDays } = await collectAggregates(orig.personnelId, run.periodStart, run.periodEnd)
      const [rules, settings] = await Promise.all([readApprovedYearRules(run.jYear), readPayrollSettings()])
      const { computePayrollLine } = await import('@/lib/payroll')
      const result = computePayrollLine({ profile: { ...profileToLite(profile), personnelId: orig.personnelId }, aggregates, rules, settings })
      const warnings = [...result.warnings]
      if (reviewPendingDays.length) warnings.push(`${reviewPendingDays.length} روز نیازمند بازبینی در داده‌های فعلی`)
      const amended = await db.payrollLine.create({
        data: {
          runId: orig.runId,
          personnelId: orig.personnelId,
          salaryProfileId: profile.id,
          snapshotJson: JSON.stringify({ amendedFrom: orig.id, rules, settings }),
          workedMinutes: aggregates.workedMinutes,
          presentDays: aggregates.presentDays,
          absentDays: aggregates.absentDays,
          leaveDaysAnnual: aggregates.leaveDaysAnnual,
          leaveDaysSick: aggregates.leaveDaysSick,
          leaveDaysUnpaid: aggregates.leaveDaysUnpaid,
          missionDays: aggregates.missionDays,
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
          warningsJson: warnings.length ? JSON.stringify(warnings) : null,
          amendedFromLineId: orig.id,
        },
      })
      await db.auditLog.create({
        data: { userId: user.id, action: 'PAYROLL_LINE_AMEND', entity: 'PayrollLine', entityId: amended.id, details: JSON.stringify({ original: orig.id, netPay: amended.netPay }) },
      })
      void recompute // (kept for API symmetry; the amendment path recomputes a single line)
      return NextResponse.json({ line: amended })
    }

    throw new ApiError(400, 'اکشن نامعتبر — finalize | adjust | amend')
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = await requireRole('ADMIN')
    const id = req.nextUrl.searchParams.get('id') || ''
    const run = await db.payrollRun.findUnique({ where: { id } })
    if (!run) throw new ApiError(404, 'دوره یافت نشد')
    if (run.status === 'FINALIZED') throw new ApiError(400, 'دورهٔ نهایی‌شده حذف نمی‌شود — از اصلاحیه استفاده کنید')
    await db.payrollRun.delete({ where: { id } })
    await db.auditLog.create({ data: { userId: user.id, action: 'PAYROLL_RUN_DELETE', entity: 'PayrollRun', entityId: id } })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
