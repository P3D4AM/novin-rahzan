import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, can, resolveScope, auditSensitive } from '@/lib/rbac'
import { rematchRawPunches } from '@/lib/raw-import'
import { recordDefaultShiftChange } from '@/lib/default-shift'
import { recalcRange } from '@/lib/attendance'
import { parseDayParam, tehranTodayMarker } from '@/lib/time'

/** v1.10.0 (§2): walk up the direct-manager chain from `managerId` — reject
 *  when it reaches `selfId` (A→B→A cycle). Bounded depth, DB-backed. */
async function managerChainCreatesCycle(managerId: string, selfId: string): Promise<boolean> {
  let cursor: string | null = managerId
  const seen = new Set<string>([selfId])
  let depth = 0
  while (cursor && depth < 100) {
    if (seen.has(cursor)) return true
    seen.add(cursor)
    const row = await db.personnel.findUnique({ where: { id: cursor }, select: { directManagerId: true } })
    cursor = row?.directManagerId ?? null
    depth++
  }
  return false
}

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const access = await requirePerm('personnel.view')
    const { id } = await ctx.params
    const p = await db.personnel.findUnique({
      where: { id },
      include: { department: true, jobTitle: true, employmentType: true, defaultShift: true, user: { select: { id: true, username: true, role: true } } },
    })
    if (!p) return NextResponse.json({ error: 'یافت نشد' }, { status: 404 })
    // v1.10.0 (§2): a detail view OUTSIDE the acting user's scope → 404 (never
    // reveal existence); sensitive fields additionally masked.
    const scope = await resolveScope(access)
    if (!scope.all && !scope.ids.has(id)) return NextResponse.json({ error: 'یافت نشد' }, { status: 404 })
    const canSeeSensitive = can(access, 'personnel.view_sensitive')
    return NextResponse.json({
      personnel: {
        ...p,
        nationalId: canSeeSensitive ? p.nationalId : undefined,
        phone: canSeeSensitive ? p.phone : undefined,
        address: canSeeSensitive ? p.address : undefined,
      },
    })
  } catch (err) {
    return fail(err)
  }
}

export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const access = await requirePerm('personnel.edit')
    const { id } = await ctx.params
    const b = await req.json()
    const before = await db.personnel.findUnique({ where: { id } })
    if (!before) throw new ApiError(404, 'پرسنل یافت نشد')
    // v1.10.1 (final-audit §6): a scoped editor may only edit people INSIDE
    // their scope — the target person is checked BEFORE any mutation (404,
    // never an existence leak; same rule as the GET above).
    const scope = await resolveScope(access)
    if (!scope.all && !scope.ids.has(id)) throw new ApiError(404, 'پرسنل یافت نشد')
    const { id: _id, createdAt, updatedAt, user: _user, defaultShiftEffectiveFrom, directManagerId, ...rest } = b
    // v1.10.0 (§2): cycle-safe direct-manager edits
    if (typeof directManagerId === 'string' && directManagerId && directManagerId !== before.directManagerId) {
      if (directManagerId === id) throw new ApiError(400, 'پرسنل نمی‌تواند مدیر مستقیم خودش باشد')
      if (await managerChainCreatesCycle(directManagerId, id)) {
        throw new ApiError(400, 'زنجیرهٔ مدیر مستقیم حلقه می‌سازد — این انتخاب مجاز نیست')
      }
      rest.directManagerId = directManagerId
    } else if (directManagerId === null || directManagerId === '') {
      rest.directManagerId = null
    }
    const p = await db.personnel.update({ where: { id }, data: { ...rest } })
    // v1.10.0 (§9): a local edit of an Ideal-mapped person is RECORDED as an
    // override (both values + reason + actor) — never silently deleted; the
    // next sync flags the mapping CONFLICT for an admin decision.
    {
      const { recordLocalOverride } = await import('@/lib/ideal-adapter')
      await recordLocalOverride({
        personnelId: id,
        entity: 'PERSONNEL',
        localId: id,
        localValue: {
          personnelCode: p.personnelCode, firstName: p.firstName, lastName: p.lastName,
          departmentId: p.departmentId, status: p.status,
        },
        idealValue: { note: 'آخرین مقدار ایده‌آل در دسترس نیست — با همگام‌سازی بعدی تکمیل می‌شود' },
        reason: 'ویرایش محلی پروندهٔ پرسنل توسط ' + ctxOrAccessUser(),
        changedBy: access.user.username,
      }).catch(() => {})
    }
    function ctxOrAccessUser() { return access.user.username }
    // Phase 2 S3 review fix 1: a defaultShiftId CHANGE records its effective
    // date (optional `defaultShiftEffectiveFrom` day param, default TODAY) —
    // historical recalculation resolves the default AS OF each day from the
    // dated history, so changing today's default never moves days before the
    // effective date. Re-submitting the SAME value writes nothing (recalc
    // stability; an unchanged edit is not a change).
    if (before && 'defaultShiftId' in b && b.defaultShiftId !== before.defaultShiftId) {
      const effectiveFrom = parseDayParam(defaultShiftEffectiveFrom) ?? tehranTodayMarker()
      await recordDefaultShiftChange({
        personId: id,
        shiftId: p.defaultShiftId,
        effectiveFrom,
        note: 'ویرایش پرسنل',
        previousShiftId: before.defaultShiftId,
      })
      // Phase 3 stage 4 (item 8 — empty daily attendance): a default-shift
      // change is a REAL trigger now — [effectiveFrom .. today] is recalculated
      // for this person so the daily-attendance view materializes rows for
      // every shift-covered day even WITHOUT punches (ABSENT/OFF/HOLIDAY/LEAVE
      // per policy). Days BEFORE effectiveFrom keep their recorded history (the
      // dated-history design — they resolve to the old default and re-running
      // them would change nothing, so they are deliberately skipped).
      // Failure is NON-fatal for the profile edit itself (best-effort semantics
      // documented in docs/): the change IS recorded; a later range recalc or
      // the next punch recovers the rows.
      await recalcRange([id], effectiveFrom, tehranTodayMarker()).catch(() => null)
    }
    // v1.3.0 (Phase 1): an edited code/deviceUserId may match UNMATCHED punches — rematch them
    // v1.3.1 (fix 3): the acting admin is recorded in the AuditLog rows
    const rematch = await rematchRawPunches({ userId: access.user.id }).catch(() => null)
    // v1.10.0 (§10): personnel edits are sensitive — audited with old→new
    // values (sensitive fields redacted in the audit helper).
    await auditSensitive({
      userId: access.user.id, action: 'PERSONNEL_UPDATE', entity: 'Personnel', entityId: id,
      old: { personnelCode: before.personnelCode, departmentId: before.departmentId, defaultShiftId: before.defaultShiftId, directManagerId: before.directManagerId, status: before.status },
      new: { personnelCode: p.personnelCode, departmentId: p.departmentId, defaultShiftId: p.defaultShiftId, directManagerId: p.directManagerId, status: p.status },
      reason: 'ویرایش پروندهٔ پرسنل',
    })
    return NextResponse.json({ personnel: p, ...(rematch ? { rematch } : {}) })
  } catch (err) {
    return fail(err)
  }
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const access = await requirePerm('personnel.delete')
    const { id } = await ctx.params
    const before = await db.personnel.findUnique({ where: { id }, select: { personnelCode: true, firstName: true, lastName: true } })
    if (!before) throw new ApiError(404, 'پرسنل یافت نشد')
    // v1.10.1 (final-audit §6): a scoped deleter may only delete people
    // INSIDE their scope (404-never-reveal, consistent with GET/PUT).
    const scope = await resolveScope(access)
    if (!scope.all && !scope.ids.has(id)) throw new ApiError(404, 'پرسنل یافت نشد')
    await db.personnel.delete({ where: { id } })
    await auditSensitive({
      userId: access.user.id, action: 'PERSONNEL_DELETE', entity: 'Personnel', entityId: id,
      old: { personnelCode: before.personnelCode, name: `${before.firstName} ${before.lastName}` },
      reason: 'حذف پرسنل',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
