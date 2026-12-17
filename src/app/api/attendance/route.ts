import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, resolveScope, type AccessContext, type ScopeFilter } from '@/lib/rbac'
import { addDays } from '@/lib/jalali'
import { parseDayParam } from '@/lib/time'
import { recalcRange } from '@/lib/attendance'
import { parseDayFilter, dayFilterWhere } from '@/lib/day-filter'

/**
 * v1.10.0-audit (§1): the recalc's TARGET SET, bounded by the acting user's
 * REAL scope on every path — exported so the scope suite proves each rule
 * against the real DB. Rules:
 *   * explicit personIds → every ID must be inside the scope (else 404,
 *     mixed allowed+denied is rejected as a whole — never partially applied)
 *   * explicit IDs must reference an ACTIVE person (the same eligibility the
 *     default selection uses; unknown/inactive → 404, never silently skipped)
 *   * empty array → 400 (never silently widens to "everyone")
 *   * non-array/non-string payload → 400 — no value can widen the allowed set
 *   * no personIds → the default is "every ACTIVE person INSIDE the scope";
 *     for a scoped user that is never "everyone", and a scope with zero
 *     visible persons recalcs nobody (empty target set, count 0).
 */
export async function selectRecalcTargets(ctx: AccessContext, scope: ScopeFilter, personIdsPayload: unknown): Promise<{ targetIds: string[]; requestedCount: number }> {
  if (personIdsPayload !== undefined && personIdsPayload !== null) {
    if (!Array.isArray(personIdsPayload) || personIdsPayload.some((id: unknown) => typeof id !== 'string' || !String(id).trim())) {
      throw new ApiError(400, 'فهرست پرسنل نامعتبر است')
    }
    const personIds = [...new Set((personIdsPayload as string[]).map((id) => id.trim()))]
    const requestedCount = personIds.length
    if (!requestedCount) throw new ApiError(400, 'فهرست پرسنل خالی است — بازه یا فهرست پرسنل را مشخص کنید')
    if (!scope.all) {
      const outside = personIds.filter((id) => !scope.ids.has(id))
      if (outside.length) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
    }
    const eligible = await db.personnel.findMany({
      where: { id: { in: personIds }, status: 'ACTIVE' },
      select: { id: true },
    })
    if (eligible.length !== personIds.length) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
    return { targetIds: personIds, requestedCount }
  }
  // default selection: ACTIVE ∩ scope (ALL → all active; otherwise the scoped
  // subset only — an empty scope selects nobody, never everyone)
  const targetIds = (
    await db.personnel.findMany({
      where: { status: 'ACTIVE', ...(scope.all ? {} : { id: { in: [...scope.ids] } }) },
      select: { id: true },
    })
  ).map((p) => p.id)
  return { targetIds, requestedCount: 0 }
}

export async function GET(req: NextRequest) {
  try {
    // v1.10.0 (§2 security fix): attendance.view (was requireRole('EMPLOYEE') —
    // the lowest rank) + ORG SCOPE. A manager sees only their subset; an
    // employee only their own days. departmentId filtering applies INSIDE the
    // scope, never around it.
    const ctx = await requirePerm('attendance.view')
    const scope = await resolveScope(ctx)
    const sp = req.nextUrl.searchParams
    // v1.6.0 (phase 1 stage 3): from/to are DATE-ONLY business days → UTC-midnight
    // markers (never timezone-shifted); identical values to the legacy parse for
    // valid input, clean 400 for junk.
    const from = parseDayParam(sp.get('from'))
    const to = parseDayParam(sp.get('to'))
    const departmentId = sp.get('departmentId') || ''
    const personId = sp.get('personId') || ''
    if (!from || !to) throw new ApiError(400, 'بازه تاریخ نامعتبر')

    // ---- v1.10.1 (final-audit §4-item14/15): demand-driven backfill ----------------
    // Work-record rows for no-punch days are AUTO-CREATED for the REQUESTED
    // range (≤ 62 days) so the ترددها view never depends on a manual recalc or
    // an unrelated event trigger: missing (person × day) rows inside the scope
    // are materialized by the same engine recalcRange uses, idempotently
    // (ABSENT/PENDING/HOLIDAY/OFF/LEAVE per policy). The write is bounded to
    // the visible scope and best-effort — a failure never breaks the read.
    const spanDays = Math.round((to.getTime() - from.getTime()) / 86400000) + 1
    if (spanDays >= 1 && spanDays <= 62) {
      try {
        const scopePersons = await db.personnel.findMany({
          where: { status: 'ACTIVE', ...(scope.all ? {} : { id: { in: [...scope.ids] } }) },
          select: { id: true },
          take: 2000,
        })
        if (scopePersons.length) {
          const existing = await db.dailyAttendance.findMany({
            where: { personId: { in: scopePersons.map((p) => p.id) }, date: { gte: from, lte: to } },
            select: { personId: true, date: true },
          })
          const have = new Set(existing.map((r) => `${r.personId}|${r.date.getTime()}`))
          const missingPersons = new Set<string>()
          for (const p of scopePersons) {
            for (let d = new Date(from.getTime()); d <= to; d = new Date(d.getTime() + 86400000)) {
              if (!have.has(`${p.id}|${d.getTime()}`)) { missingPersons.add(p.id); break }
            }
          }
          if (missingPersons.size) {
            await recalcRange([...missingPersons], from, addDays(to, 1))
          }
        }
      } catch {
        /* best-effort — the read below still answers honestly */
      }
    }

    // ---- v1.10.0 (§5): server-side late/early-leave filters (full data, not page) ----
    // v1.10.3 (§2): the GROUPED multi-select day filters — checkboxes in the
    // ترددها tab, OR-within-group / AND-between-groups, all applied in the
    // DB query (never on the current page). parseDayFilter accepts BOTH the
    // new grouped payload and the legacy single-value params (status/late/
    // early/anyFlag/review); unknown values → 400 (never silently ignored).
    const spObj: Record<string, unknown> = {}
    const repeated: Record<string, string[]> = {}
    sp.forEach((v, k) => {
      if (k in repeated) repeated[k].push(v)
      else repeated[k] = [v]
    })
    for (const [k, vs] of Object.entries(repeated)) {
      spObj[k] = vs.length > 1 ? vs : vs[0]
    }
    const parsed = parseDayFilter(spObj)
    if (parsed.error) throw new ApiError(400, parsed.error)
    const dayFilter = dayFilterWhere(parsed.sel)
    const where: Record<string, unknown> = {
      date: { gte: from, lte: to },
      ...(dayFilter ?? {}),
    }

    // ---- scope enforcement (v1.10.0 §2) ----
    if (scope.all) {
      if (departmentId) where.person = { departmentId }
      if (personId) where.personId = personId
    } else {
      const visibleIds = [...scope.ids]
      if (!visibleIds.length) return NextResponse.json({ records: [], scopeLimited: true })
      if (personId) {
        if (!visibleIds.includes(personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')
        where.personId = personId
      } else {
        where.personId = { in: visibleIds }
      }
      if (departmentId) where.person = { departmentId }
    }

    const records = await db.dailyAttendance.findMany({
      where,
      include: {
        person: {
          select: {
            id: true, firstName: true, lastName: true, personnelCode: true,
            department: { select: { name: true } },
            jobTitle: { select: { name: true } },
          },
        },
        shift: { select: { id: true, name: true, color: true } },
        // v1.10.1 (final-audit §8-item9): the leave TYPE rides along so a sick
        // leave renders «مرخصی استعلاجی» in the ترددها tab too (exactly the
        // include /api/reports already had — the mislabel was a v1.10.0 gap).
        leaveType: { select: { id: true, name: true, isSick: true, isMission: true } },
      },
      // v1.9.3 (task 2): default order = NEWEST first (dates descend).
      orderBy: [{ date: 'desc' }, { person: { personnelCode: 'asc' } }],
      take: 5000,
    })
    // v1.10.1 (final-audit §8-item7): the TRUE total for the requested filter
    // (independent of the 5000-row read bound) so the UI can say honestly
    // that the view is truncated instead of silently paging a subset.
    const total = await db.dailyAttendance.count({ where })
    return NextResponse.json({ records, total, truncated: records.length < total })
  } catch (err) {
    return fail(err)
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requirePerm('attendance.edit')
    // v1.10.0-audit (§1): the target set is resolved with the acting user's
    // REAL scope — the previous version silently fell back to "every active
    // person" and accepted out-of-scope IDs verbatim (audit finding).
    const scope = await resolveScope(ctx)
    const b = await req.json()
    const from = parseDayParam(String(b.from))
    const to = parseDayParam(String(b.to))
    if (!from || !to || to < from) throw new ApiError(400, 'بازه تاریخ نامعتبر')
    const { targetIds, requestedCount } = await selectRecalcTargets(ctx, scope, b.personIds)

    const count = await recalcRange(targetIds, from, addDays(to, 1))
    await db.auditLog.create({
      data: {
        userId: ctx.user.id,
        action: 'ATTENDANCE_RECALC',
        entity: 'DailyAttendance',
        // the audit entry records the operation's REAL reach so the scope the
        // recalc actually ran under is traceable afterwards
        details: JSON.stringify({
          from: from.toISOString(),
          to: to.toISOString(),
          count,
          scopeType: ctx.scopeType,
          scopeAll: scope.all,
          scopeSize: scope.all ? null : scope.ids.size,
          requestedCount,
          targetIds: targetIds.length <= 100 ? targetIds : targetIds.slice(0, 100),
        }),
      },
    })
    return NextResponse.json({ ok: true, count })
  } catch (err) {
    return fail(err)
  }
}

/**
 * v1.9.3 (§4) — manager review of an abnormal day: record the review
 * conclusion (free text + a suggested OUTCOME CATEGORY chosen by the
 * manager — never auto-diagnosed). The engine's recalculation keeps this
 * decision (a RESOLVED row is never flipped back to NEEDED by a recalc);
 * clearing the review returns the row to the engine's derived state.
 */
export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('attendance.review')
    const b = await req.json()
    if (!b.id) throw new ApiError(400, 'شناسه ردیف لازم است')
    const row = await db.dailyAttendance.findUnique({ where: { id: b.id } })
    if (!row) throw new ApiError(404, 'ردیف کارکرد یافت نشد')
    // v1.10.0 (§2): a scoped reviewer may only review people inside their scope.
    const scope = await resolveScope(ctx)
    if (!scope.all && !scope.ids.has(row.personId)) throw new ApiError(404, 'موردی برای نمایش یافت نشد')

    if (b.action === 'review') {
      const outcome = b.outcome ?? null
      if (outcome !== null && !['WRONG_FINGER', 'REAL_EXIT_RETURN', 'RE_REGISTER', 'INCOMPLETE_PUNCH', 'OTHER'].includes(outcome)) {
        throw new ApiError(400, 'نتیجهٔ بازبینی نامعتبر است')
      }
      const updated = await db.dailyAttendance.update({
        where: { id: b.id },
        data: {
          reviewStatus: 'RESOLVED',
          reviewNote: b.note ?? null,
          reviewOutcome: outcome,
          reviewedBy: ctx.user.username,
          reviewedAt: new Date(),
        },
      })
      await db.auditLog.create({
        data: {
          userId: ctx.user.id,
          action: 'DAILY_REVIEW_RESOLVE',
          entity: 'DailyAttendance',
          entityId: b.id,
          details: JSON.stringify({ outcome, note: b.note ?? null }),
          reason: b.note ?? null,
        },
      })
      return NextResponse.json({ record: updated })
    }

    if (b.action === 'clear-review') {
      // return to the engine's DERIVED state: the stored note still carries
      // the pairing anomaly codes, so review-needed is re-derivable from them
      // (exactly what recalcRange would write on the next pass).
      const needsReview = /DUPLICATE_IN|OUT_WITHOUT_IN|DUPLICATE_OUT|IN_WITHOUT_OUT|SIMULTANEOUS/.test(row.note ?? '')
      const updated = await db.dailyAttendance.update({
        where: { id: b.id },
        data: {
          reviewStatus: needsReview ? 'NEEDED' : 'NONE',
          reviewNote: null,
          reviewOutcome: null,
          reviewedBy: null,
          reviewedAt: null,
        },
      })
      await db.auditLog.create({
        data: { userId: ctx.user.id, action: 'DAILY_REVIEW_CLEAR', entity: 'DailyAttendance', entityId: b.id },
      })
      return NextResponse.json({ record: updated })
    }

    throw new ApiError(400, 'اکشن نامعتبر — review یا clear-review')
  } catch (err) {
    return fail(err)
  }
}
