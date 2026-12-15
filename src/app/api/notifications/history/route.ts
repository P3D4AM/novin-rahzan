import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, can } from '@/lib/rbac'

/**
 * v1.10.0 (§7) — persistent notification HISTORY with search / filters /
 * server-side pagination / detail.
 *
 *   GET ?q=&type=&source=&read=&from=&to=&page=&pageSize=
 *     → { items: [{id,title,body,type,source,createdAt,read,refId,userId,username}], total, page, pageSize }
 *
 *   * every user sees their OWN history;
 *   * users with notifications.history see ALL users' history (userId +
 *     username resolved per row);
 *   * nothing is ever deleted from here — the bell's "clear" only marks read.
 */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requirePerm('notifications.view_own')
    const wide = can(ctx, 'notifications.history')
    const sp = req.nextUrl.searchParams
    const q = sp.get('q')?.trim() || ''
    const type = sp.get('type') || ''
    const source = sp.get('source') || ''
    const read = sp.get('read') // '1' | '0' | '' (all)
    const from = sp.get('from')
    const to = sp.get('to')
    const page = Math.max(1, Number(sp.get('page') || 1))
    const pageSize = Math.min(100, Math.max(10, Number(sp.get('pageSize') || 25)))

    const where: Record<string, unknown> = {}
    if (!wide) where.userId = ctx.user.id
    else if (sp.get('userId')) where.userId = sp.get('userId')
    // v1.10.1 (final-audit §7-item5): RECIPIENT FILTER by username — resolved
    // server-side to the user id WITHOUT any new permission surface (a
    // notifications.history holder needs no users.view to filter by a name;
    // unknown username → visibly empty result, never an existence oracle).
    else if (sp.get('username')) {
      const u = await db.user.findUnique({ where: { username: String(sp.get('username')).trim() }, select: { id: true } })
      where.userId = u?.id ?? '___NONE___'
    }
    if (q) {
      where.OR = [{ title: { contains: q } }, { body: { contains: q } }]
    }
    if (type) where.type = type
    if (source) where.source = source
    if (read === '1') where.read = true
    if (read === '0') where.read = false
    if (from || to) {
      // date-only params are Tehran business days (YYYY-MM-DD or marker ISO)
      const { parseDayParam } = await import('@/lib/time')
      const f = parseDayParam(from)
      const t = to ? parseDayParam(to) : null
      if ((from && !f) || (to && !t)) throw new ApiError(400, 'بازه تاریخ نامعتبر')
      const end = t ? new Date(t.getTime() + 24 * 3600 * 1000) : null
      where.createdAt = { ...(f ? { gte: f } : {}), ...(end ? { lt: end } : {}) }
    }

    const total = await db.notification.count({ where })
    const rows = await db.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    })
    // resolve recipient usernames OUTSIDE the query — Notification.userId is a
    // soft link (no hard FK, same decision as User.role; see schema notes).
    let userBy = new Map<string, { username: string }>()
    if (wide) {
      const uids = [...new Set(rows.map((r) => r.userId).filter((x): x is string => !!x))]
      if (uids.length) {
        const users = await db.user.findMany({ where: { id: { in: uids } }, select: { id: true, username: true } })
        userBy = new Map(users.map((u) => [u.id, { username: u.username }]))
      }
    }
    return NextResponse.json({
      items: rows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        type: r.type,
        source: r.source ?? 'SYSTEM',
        createdAt: r.createdAt,
        read: r.read,
        refId: r.refId,
        userId: r.userId,
        username: wide ? (userBy.get(r.userId ?? '')?.username ?? null) : ctx.user.username,
      })),
      total,
      page,
      pageSize,
      wide,
    })
  } catch (err) {
    return fail(err)
  }
}
