import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, auditSensitive } from '@/lib/rbac'
import { reapplyIdealValueOfLink } from '@/lib/ideal-adapter'
import { recalcRange } from '@/lib/attendance'

/**
 * v1.10.0-audit (§2) — admin RESOLUTION of an Ideal sync conflict on a synced
 * leave/mission link. The decision is AUDITED (with the chosen side + note),
 * the override log rows are CLOSED (resolvedAt/resolvedBy — never deleted;
 * full history stays visible), and the link is returned to ACTIVE:
 *
 *   ACCEPT_IDEAL → the next sync re-applies the Ideal payload authoritatively
 *                  (the local value will be overwritten by the source of truth
 *                  the admin just chose).
 *   KEEP_LOCAL   → the local value stands; the link stays with the last-seen
 *                  canonical Ideal payload so a later REAL change from Ideal
 *                  (a different canonical) still applies — and both values
 *                  stay comparable in the override history.
 *
 * v1.10.1 (final-audit §10-item16): PERSONNEL conflicts are resolvable too —
 * POST { personId, decision, note } closes the mapping's open overrides;
 *   ACCEPT_IDEAL re-applies the mapping's last-seen Ideal name NOW,
 *   KEEP_LOCAL keeps the local profile, and the mapping returns to ACTIVE.
 * Permission: ideal.sync (the admin operating the integration decides).
 */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('ideal.sync')
    const b = await req.json()
    if (!['ACCEPT_IDEAL', 'KEEP_LOCAL'].includes(b.decision)) throw new ApiError(400, 'تصمیم نامعتبر است (ACCEPT_IDEAL | KEEP_LOCAL)')
    const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim() : null
    if (!note) throw new ApiError(400, 'دلیل تصمیم الزامی است')

    // ---- v1.10.1: PERSONNEL conflict resolution --------------------------
    if (b.personId) {
      const map = await db.idealPersonMap.findFirst({ where: { personnelId: String(b.personId) } })
      if (!map) throw new ApiError(404, 'نگاشت پرسنل یافت نشد')
      if (map.status !== 'CONFLICT') throw new ApiError(400, 'این نگاشت در وضعیت مغایرت نیست')
      const person = await db.personnel.findUnique({ where: { id: map.personnelId } })
      if (!person) throw new ApiError(404, 'پرسنل یافت نشد')
      const closed = await db.idealOverrideLog.updateMany({
        where: { personnelId: map.personnelId, entity: 'PERSONNEL', localId: map.personnelId, resolvedAt: null },
        data: { resolvedAt: new Date(), resolvedBy: ctx.user.username },
      })
      if (b.decision === 'ACCEPT_IDEAL' && map.idealName) {
        // re-apply the last-seen Ideal master data (the mapping's recorded
        // value) — first token = first name, the rest = last name
        const parts = String(map.idealName).trim().split(/\s+/)
        const firstName = parts.shift() ?? person.firstName
        const lastName = parts.join(' ') || person.lastName
        await db.personnel.update({ where: { id: person.id }, data: { firstName, lastName } })
        await auditSensitive({
          userId: ctx.user.id, action: 'IDEAL_PERSON_APPLY', entity: 'Personnel', entityId: person.id,
          old: { name: `${person.firstName} ${person.lastName}`.trim() },
          new: { name: String(map.idealName), source: 'accept-ideal' },
          reason: `پذیرش مقدار ایده‌آل توسط مدیر: ${note}`,
          source: 'IDEAL',
        })
      }
      await db.idealPersonMap.update({ where: { id: map.id }, data: { status: 'ACTIVE', lastSeenAt: new Date() } })
      await auditSensitive({
        userId: ctx.user.id,
        action: 'IDEAL_PERSONNEL_CONFLICT_RESOLVE',
        entity: 'IdealPersonMap',
        entityId: map.id,
        old: { status: 'CONFLICT', overridesClosed: closed.count, localName: `${person.firstName} ${person.lastName}`.trim() },
        new: { decision: b.decision, status: 'ACTIVE', idealName: map.idealName },
        reason: note,
        source: 'IDEAL',
      })
      return NextResponse.json({ ok: true, closedOverrides: closed.count, entity: 'PERSONNEL' })
    }

    // ---- leave/mission link resolution (unchanged behavior) --------------
    if (!b.linkId) throw new ApiError(400, 'شناسهٔ رکورد الزامی است')
    const link = await db.idealLeaveLink.findUnique({ where: { id: String(b.linkId) } })
    if (!link) throw new ApiError(404, 'رکورد نگاشت یافت نشد')
    if (link.status !== 'CONFLICT') throw new ApiError(400, 'این رکورد در وضعیت مغایرت نیست')

    // close the OPEN overrides of this link's local row (history preserved)
    const closed = await db.idealOverrideLog.updateMany({
      where: {
        personnelId: link.personnelId,
        entity: link.kind,
        ...(link.leaveRequestId ? { localId: link.leaveRequestId } : {}),
        resolvedAt: null,
      },
      data: { resolvedAt: new Date(), resolvedBy: ctx.user.username },
    })

    if (b.decision === 'KEEP_LOCAL') {
      // the local row is now the acknowledged truth: the link stays with the
      // last-seen Ideal payload for comparison but returns to ACTIVE so a
      // FUTURE real change from Ideal (a different canonical) still applies
      await db.idealLeaveLink.update({ where: { id: link.id }, data: { status: 'ACTIVE' } })
    } else {
      // ACCEPT_IDEAL: re-apply the recorded Ideal payload to the local row NOW
      // (the closed overrides no longer block it); the affected attendance
      // range is recalculated exactly like a sync apply would
      const applied = await reapplyIdealValueOfLink(link.id, { id: ctx.user.id, username: ctx.user.username })
      if (!applied.ok) throw new ApiError(500, 'اعمال مجدد مقدار ایده‌آل ناموفق بود — رکورد پیوند ناسالم است')
      if (applied.recalc) await recalcRange([applied.recalc.personId], applied.recalc.from, applied.recalc.to)
    }

    await auditSensitive({
      userId: ctx.user.id,
      action: 'IDEAL_CONFLICT_RESOLVE',
      entity: 'IdealLeaveLink',
      entityId: link.id,
      old: { linkStatus: 'CONFLICT', overridesClosed: closed.count },
      new: { decision: b.decision, linkStatus: 'ACTIVE' },
      reason: note,
      source: 'IDEAL',
    })
    return NextResponse.json({ ok: true, closedOverrides: closed.count })
  } catch (err) {
    return fail(err)
  }
}
