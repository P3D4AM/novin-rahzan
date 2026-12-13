import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireAuth } from '@/lib/auth'
import { fail } from '@/lib/api'
import { runAbsenceSweep } from '@/lib/notify'

/**
 * v1.10.0 (§7) — the BELL endpoint. Per-user rows ONLY: the v1.9.3 OR(role)
 * clause is gone (role-broadcast rows stopped being created; legacy ones were
 * converted by the migration and hidden from bells). `read` is therefore a
 * truly per-user state — one user marking read never affects another.
 * Clearing the bell only MARKS rows read; NOTHING is deleted — the persistent
 * history lives in /api/notifications/history.
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireAuth()
    const sp = req.nextUrl.searchParams
    const all = sp.get('all') === '1'
    const where = {
      userId: user.id,
      ...(all ? {} : { read: false }),
    }
    const items = await db.notification.findMany({ where, orderBy: { createdAt: 'desc' }, take: 100 })
    const unread = await db.notification.count({ where: { userId: user.id, read: false } })
    return NextResponse.json({ items, unread })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = await requireAuth()
    const b = await req.json().catch(() => ({}))
    if (b.id) {
      await db.notification.updateMany({ where: { id: b.id, userId: user.id }, data: { read: true } })
    } else {
      await db.notification.updateMany({ where: { userId: user.id, read: false }, data: { read: true } })
    }
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}

/** run absence sweep manually */
export async function POST() {
  try {
    const { requirePerm } = await import('@/lib/rbac')
    await requirePerm('notifications.manage_rules')
    const result = await runAbsenceSweep()
    return NextResponse.json(result)
  } catch (err) {
    return fail(err)
  }
}
