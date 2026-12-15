import { NextResponse } from 'next/server'
import { fail } from '@/lib/api'
import { getAccess, can, resolveScope } from '@/lib/rbac'
import { signRealtimeTicket } from '@/lib/rt-secret'

/**
 * v1.10.1 (final-audit §6): short-lived realtime room ticket.
 *
 * Any authenticated user may request one; the ROOMS are computed server-side
 * from the user's CURRENT permissions + org scope (fresh every request, so a
 * permission change takes effect on the next ticket):
 *   u:<userId>     their own per-user events (notification bell)
 *   sys            generic system events (device-sync counts only)
 *   awvall         attendance.view holder with UNRESTRICTED scope — live punch feed
 *   p:<personId>   attendance.view holder whose scope covers that person — a
 *                  scoped manager hears ONLY their subset's punches
 * A ticket expires in 15 minutes; the client re-fetches on reconnect.
 */
const TICKET_TTL_MS = 15 * 60 * 1000
const MAX_PERSON_ROOMS = 500

export async function GET() {
  try {
    const ctx = await getAccess()
    const scope = await resolveScope(ctx)
    const rooms = [`u:${ctx.user.id}`, 'sys']
    if (can(ctx, 'attendance.view')) {
      if (scope.all) {
        rooms.push('awvall')
      } else {
        const personIds = [...scope.ids]
        if (personIds.length && personIds.length <= MAX_PERSON_ROOMS) {
          for (const id of personIds) rooms.push(`p:${id}`)
        }
        // > MAX_PERSON_ROOMS scoped users simply get no live punch feed (the
        // REST APIs remain their fully-scoped surface) — never the org-wide room.
      }
    }
    const ticket = signRealtimeTicket({ uid: ctx.user.id, exp: Date.now() + TICKET_TTL_MS, rooms })
    return NextResponse.json({ ticket, rooms: rooms.length, ttlMs: TICKET_TTL_MS })
  } catch (err) {
    return fail(err)
  }
}
