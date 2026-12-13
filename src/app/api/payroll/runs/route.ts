import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, auditSensitive } from '@/lib/rbac'
import { computePayrollRun, parseLineJson, type RunComputationResult } from '@/lib/payroll-run'
import type { PayLineItem } from '@/lib/payroll'

/**
 * v1.9.3 (§7.5–7.7) / v1.10.0 (§3) — payroll runs (دوره‌های حقوق).
 *
 * GET                  → list runs (with line counts + sums incl. APPROVED amendments)
 * GET  ?id=<runId>     → run + full lines (payslip data) + amendments
 * POST { jYear, jMonth }                    → create/recompute a DRAFT run
 * PUT  { id, action: 'finalize' }           → lock the period (audit)
 * PUT  { action: 'adjust', lineId, kind, key, label, amount, reason }
 *      → add a manual correction line-item to a DRAFT run's line ONLY.
 *        v1.10.0 SECURITY/FIX: FINALIZED lines are FROZEN — the v1.9.3 route
 *        mutated them directly (the documented FINALIZED lock was not enforced);
 *        now it answers 400 with a pointer to amendments.
 * PUT  { action: 'amend', lineId, adjustments[], reason }
 *      → create a PayrollAmendment on a FINALIZED line (old/new net kept,
 *        mandatory reason, audited). The ORIGINAL line is never touched.
 * PUT  { action: 'amend-approve', amendmentId } → approve an amendment.
 * PUT  { action: 'amend-delete', amendmentId } → remove a DRAFT amendment.
 */
export async function GET(req: NextRequest) {
  try {
    await requirePerm('payroll.view')
    const id = req.nextUrl.searchParams.get('id') || ''
    if (id) {
      const run = await db.payrollRun.findUnique({
        where: { id },
        include: {
          lines: {
            include: { personnel: { select: { id: true, firstName: true, lastName: true, personnelCode: true, department: { select: { name: true } } } } },
            orderBy: { personnel: { personnelCode: 'asc' } },
          },
          amendments: {
            include: { personnel: { select: { firstName: true, lastName: true, personnelCode: true } } },
            orderBy: { createdAt: 'asc' },
          },
        },
      })
      if (!run) throw new ApiError(404, 'دوره یافت نشد')
      return NextResponse.json({ run })
    }
    const runs = await db.payrollRun.findMany({
      orderBy: [{ jYear: 'desc' }, { jMonth: 'desc' }],
      include: {
        lines: { select: { id: true, netPay: true, grossEarnings: true, totalDeductions: true, adjusted: true } },
        amendments: { select: { id: true, oldNetPay: true, newNetPay: true, status: true } },
      },
    })
    return NextResponse.json({
      runs: runs.map((r) => {
        const approvedAmendments = r.amendments.filter((a) => a.status === 'APPROVED')
        const amendmentDelta = approvedAmendments.reduce((s, a) => s + (a.newNetPay - a.oldNetPay), 0)
        return {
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
          // v1.10.0 (§3): the run total = frozen lines + APPROVED amendment
          // deltas — amendments are NEVER silently merged into lines.
          totalNet: r.lines.reduce((s, l) => s + l.netPay, 0) + amendmentDelta,
          adjustedCount: r.lines.filter((l) => l.adjusted).length,
          amendmentCount: r.amendments.length,
          approvedAmendmentCount: approvedAmendments.length,
        }
      }),
    })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('payroll.compute')
    const b = await req.json()
    const jYear = Number(b.jYear)
    const jMonth = Number(b.jMonth)
    if (!Number.isInteger(jYear) || jYear < 1300 || jYear > 1500 || !Number.isInteger(jMonth) || jMonth < 1 || jMonth > 12) {
      throw new ApiError(400, 'سال و ماه شمسی نامعتبر است')
    }
    // v1.10.0 (§3): a FINALIZED period can never be recomputed in place —
    // that would rewrite paid history. Corrections go through amendments.
    const existing = await db.payrollRun.findUnique({ where: { jYear_jMonth: { jYear, jMonth } } })
    if (existing?.status === 'FINALIZED') {
      throw new ApiError(400, 'این دوره نهایی شده است — بازمحاسبهٔ درجا مجاز نیست؛ از اصلاحیه استفاده کنید')
    }
    let result: RunComputationResult
    try {
      result = await computePayrollRun({ jYear, jMonth })
    } catch (e) {
      throw new ApiError(400, e instanceof Error ? e.message : 'محاسبه دوره ناموفق بود')
    }
    await db.auditLog.create({
      data: { userId: ctx.user.id, action: 'PAYROLL_RUN_COMPUTE', entity: 'PayrollRun', entityId: result.runId, details: JSON.stringify({ jYear, jMonth, lines: result.lines }), reason: 'محاسبهٔ دوره' },
    })
    return NextResponse.json(result)
  } catch (err) {
    return fail(err)
  }
}

/** Sum of APPROVED amendment deltas already recorded for one line. */
async function approvedAmendmentDelta(sourceLineId: string): Promise<number> {
  const rows = await db.payrollAmendment.findMany({ where: { sourceLineId, status: 'APPROVED' } })
  return rows.reduce((s, a) => s + (a.newNetPay - a.oldNetPay), 0)
}

export async function PUT(req: NextRequest) {
  try {
    const b = await req.json()

    if (b.action === 'finalize') {
      const ctx = await requirePerm('payroll.finalize')
      if (!b.id) throw new ApiError(400, 'شناسه دوره الزامی است')
      const run = await db.payrollRun.findUnique({ where: { id: b.id }, include: { lines: { select: { id: true } } } })
      if (!run) throw new ApiError(404, 'دوره یافت نشد')
      if (run.status === 'FINALIZED') throw new ApiError(400, 'این دوره قبلاً نهایی شده است')
      if (run.lines.length === 0) throw new ApiError(400, 'دوره بدون فیش قابل نهایی‌سازی نیست')
      const updated = await db.payrollRun.update({
        where: { id: b.id },
        data: { status: 'FINALIZED', finalizedAt: new Date(), finalizedBy: ctx.user.username },
      })
      await auditSensitive({
        userId: ctx.user.id, action: 'PAYROLL_RUN_FINALIZE', entity: 'PayrollRun', entityId: b.id,
        new: { lines: run.lines.length }, reason: 'نهایی‌سازی دورهٔ حقوق',
      })
      return NextResponse.json({ run: updated })
    }

    if (b.action === 'adjust') {
      const ctx = await requirePerm('payroll.adjust')
      if (!b.lineId) throw new ApiError(400, 'شناسه فیش الزامی است')
      if (!b.reason || !String(b.reason).trim()) throw new ApiError(400, 'ثبت دلیل اصلاح الزامی است')
      const amount = Number(b.amount)
      if (!Number.isFinite(amount) || amount <= 0) throw new ApiError(400, 'مبلغ اصلاح باید عدد مثبت باشد')
      const kind = b.kind === 'deduction' ? 'deduction' : 'earning'
      if (!b.key || !b.label) throw new ApiError(400, 'کلید و عنوان ردیف اصلاح الزامی است')
      const line = await db.payrollLine.findUnique({ where: { id: b.lineId } })
      if (!line) throw new ApiError(404, 'فیش یافت نشد')
      const run = await db.payrollRun.findUnique({ where: { id: line.runId } })
      // v1.10.0 (§3) — THE FIX: FINALIZED lines are FROZEN. The v1.9.3 route
      // edited them in place, breaking the documented lock contract.
      if (!run || run.status === 'FINALIZED') {
        throw new ApiError(400, 'فیش دورهٔ نهایی‌شده قابل اصلاح مستقیم نیست — اصلاحیه ثبت کنید (عملیات amend)')
      }
      const item: PayLineItem = {
        key: String(b.key),
        label: String(b.label),
        formula: `اصلاح دستی توسط ${ctx.user.username}: ${String(b.reason).trim()}`,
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
          adjustedBy: ctx.user.username,
          adjustedAt: new Date(),
        },
      })
      await auditSensitive({
        userId: ctx.user.id, action: 'PAYROLL_LINE_ADJUST', entity: 'PayrollLine', entityId: b.lineId,
        old: { netPay: line.netPay, grossEarnings: line.grossEarnings, totalDeductions: line.totalDeductions },
        new: { kind, key: b.key, amount, reason: String(b.reason).trim(), netPay: updated.netPay },
        reason: String(b.reason).trim(),
      })
      return NextResponse.json({ line: updated })
    }

    if (b.action === 'amend') {
      const ctx = await requirePerm('payroll.amend')
      if (!b.lineId) throw new ApiError(400, 'شناسه فیش الزامی است')
      if (!b.reason || !String(b.reason).trim()) throw new ApiError(400, 'ثبت دلیل اصلاحیه الزامی است')
      const orig = await db.payrollLine.findUnique({ where: { id: b.lineId } })
      if (!orig) throw new ApiError(404, 'فیش یافت نشد')
      const run = await db.payrollRun.findUnique({ where: { id: orig.runId } })
      if (!run || run.status !== 'FINALIZED') throw new ApiError(400, 'اصلاحیه فقط برای دورهٔ نهایی‌شده معنا دارد')
      // explicit adjustments array: [{kind, key, label, amount, insuranceSubject?, taxSubject?}]
      const raw = Array.isArray(b.adjustments) ? b.adjustments : []
      if (!raw.length) throw new ApiError(400, 'حداقل یک ردیف اصلاحیه لازم است')
      type Adj = { kind: 'earning' | 'deduction'; key: string; label: string; amount: number; insuranceSubject: boolean; taxSubject: boolean }
      const adjustments: Adj[] = []
      for (const r of raw) {
        const amount = Number(r?.amount)
        if (!r?.key || !r?.label || !Number.isFinite(amount) || amount <= 0) {
          throw new ApiError(400, 'هر ردیف اصلاحیه باید کلید/عنوان/مبلغ مثبت داشته باشد')
        }
        adjustments.push({
          kind: r.kind === 'deduction' ? 'deduction' : 'earning',
          key: String(r.key), label: String(r.label), amount: Math.round(amount),
          insuranceSubject: !!r.insuranceSubject, taxSubject: !!r.taxSubject,
        })
      }
      const delta = adjustments.reduce((s, a) => s + (a.kind === 'earning' ? a.amount : -a.amount), 0)
      // oldNet = frozen line + ALL prior APPROVED amendments (sequential corrections)
      const priorDelta = await approvedAmendmentDelta(orig.id)
      const oldNetPay = orig.netPay + priorDelta
      const newNetPay = oldNetPay + delta
      const created = await db.payrollAmendment.create({
        data: {
          runId: orig.runId,
          personnelId: orig.personnelId,
          sourceLineId: orig.id,
          adjustmentsJson: JSON.stringify(adjustments),
          oldNetPay,
          newNetPay,
          reason: String(b.reason).trim(),
          status: 'DRAFT',
          createdBy: ctx.user.username,
        },
      })
      await auditSensitive({
        userId: ctx.user.id, action: 'PAYROLL_AMENDMENT_CREATE', entity: 'PayrollAmendment', entityId: created.id,
        old: { sourceLineId: orig.id, oldNetPay, priorApprovedDelta: priorDelta },
        new: { adjustments, newNetPay, reason: String(b.reason).trim() },
        reason: String(b.reason).trim(),
      })
      return NextResponse.json({ amendment: created })
    }

    if (b.action === 'amend-approve' || b.action === 'amend-delete') {
      const ctx = await requirePerm('payroll.amend')
      if (!b.amendmentId) throw new ApiError(400, 'شناسه اصلاحیه الزامی است')
      const row = await db.payrollAmendment.findUnique({ where: { id: b.amendmentId } })
      if (!row) throw new ApiError(404, 'اصلاحیه یافت نشد')
      if (b.action === 'amend-delete') {
        if (row.status === 'APPROVED') throw new ApiError(400, 'اصلاحیهٔ تأییدشده حذف نمی‌شود')
        await db.payrollAmendment.delete({ where: { id: row.id } })
        await auditSensitive({
          userId: ctx.user.id, action: 'PAYROLL_AMENDMENT_DELETE', entity: 'PayrollAmendment', entityId: row.id,
          old: { oldNetPay: row.oldNetPay, newNetPay: row.newNetPay, reason: row.reason }, reason: 'حذف اصلاحیهٔ پیش‌نویس',
        })
        return NextResponse.json({ ok: true })
      }
      if (row.status === 'APPROVED') throw new ApiError(400, 'این اصلاحیه قبلاً تأیید شده است')
      const updated = await db.payrollAmendment.update({
        where: { id: row.id },
        data: { status: 'APPROVED', approvedBy: ctx.user.username, approvedAt: new Date() },
      })
      await auditSensitive({
        userId: ctx.user.id, action: 'PAYROLL_AMENDMENT_APPROVE', entity: 'PayrollAmendment', entityId: row.id,
        old: { status: 'DRAFT' }, new: { status: 'APPROVED', netEffect: updated.newNetPay - updated.oldNetPay },
        reason: 'تأیید اصلاحیه',
      })
      return NextResponse.json({ amendment: updated })
    }

    throw new ApiError(400, 'اکشن نامعتبر — finalize | adjust | amend | amend-approve | amend-delete')
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await requirePerm('payroll.compute')
    const id = req.nextUrl.searchParams.get('id') || ''
    const run = await db.payrollRun.findUnique({ where: { id } })
    if (!run) throw new ApiError(404, 'دوره یافت نشد')
    if (run.status === 'FINALIZED') throw new ApiError(400, 'دورهٔ نهایی‌شده حذف نمی‌شود — از اصلاحیه استفاده کنید')
    await db.payrollRun.delete({ where: { id } })
    await auditSensitive({
      userId: ctx.user.id, action: 'PAYROLL_RUN_DELETE', entity: 'PayrollRun', entityId: id,
      old: { jYear: run.jYear, jMonth: run.jMonth, status: run.status }, reason: 'حذف دورهٔ پیش‌نهایی',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
