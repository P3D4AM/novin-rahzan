import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { requirePerm } from '@/lib/rbac'
import { fail } from '@/lib/api'
import { dispatchSmsOutbox } from '@/lib/sms'

/**
 * v1.9.3 (§9.5) — SMS outbox history (تاریخچه پیامک‌ها).
 *
 * GET  ?status=&page=&pageSize=  → paged history (newest first) + counters
 * POST { action: 'retry', id }        → reset a FAILED message to PENDING
 * POST { action: 'dispatch' }         → run ONE dispatch pass immediately
 *      (the scheduler does this automatically; this is the manual nudge)
 */
export async function GET(req: NextRequest) {
  try {
    (await requirePerm('sms.view'))
    const sp = req.nextUrl.searchParams
    const status = sp.get('status') || ''
    const page = Math.max(1, Number(sp.get('page') || 1))
    const pageSize = Math.min(200, Number(sp.get('pageSize') || 50))
    const where = status ? { status } : undefined
    const [total, items, counters] = await Promise.all([
      db.smsOutbox.count({ where }),
      db.smsOutbox.findMany({
        where,
        include: { person: { select: { firstName: true, lastName: true, personnelCode: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      db.smsOutbox.groupBy({ by: ['status'], _count: { _all: true } }),
    ])
    const statusCounts: Record<string, number> = {}
    for (const c of counters) statusCounts[c.status] = c._count._all
    return NextResponse.json({ items, total, statusCounts })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    // v1.10.1 (final-audit §6): retry/dispatch are OPERATIONS on the send
    // queue (they can trigger real sends) — a view-only permission is not
    // enough; the edit-settings gate is the operational SMS permission.
    const user = (await requirePerm('sms.edit_settings')).user
    const b = await req.json()

    if (b.action === 'retry') {
      if (!b.id) throw new ApiError(400, 'شناسه الزامی است')
      const row = await db.smsOutbox.findUnique({ where: { id: b.id } })
      if (!row) throw new ApiError(404, 'پیامک یافت نشد')
      if (row.status === 'SENT') throw new ApiError(400, 'این پیامک ارسال شده است')
      const item = await db.smsOutbox.update({
        where: { id: b.id },
        data: { status: 'PENDING', nextAttemptAt: new Date(), error: null },
      })
      await db.auditLog.create({ data: { userId: user.id, action: 'SMS_RETRY', entity: 'SmsOutbox', entityId: b.id } })
      return NextResponse.json({ item })
    }

    if (b.action === 'dispatch') {
      const summary = await dispatchSmsOutbox(new Date())
      return NextResponse.json(summary)
    }

    throw new ApiError(400, 'اکشن نامعتبر — retry | dispatch')
  } catch (err) {
    return fail(err)
  }
}
