import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { ApiError } from '@/lib/auth'
import { fail } from '@/lib/api'
import { requirePerm, auditSensitive } from '@/lib/rbac'
import { readIdealSettings } from '@/lib/ideal-adapter'
import { isEncryptedSecret, secretUnreadable, encryptSecret } from '@/lib/secret-box'

/**
 * v1.10.0 (§9) — Ideal integration status & configuration.
 *
 *   GET                          → status: settings (key masked + unreadable flag),
 *                                  path templates, mapping stats, last sync runs,
 *                                  override count. (ideal.view)
 *   PUT { enabled?, baseUrl?, apiKey?, personnelSync?, leaveSync?, missionSync?,
 *        pollMinutes?, paths?: { listEmployees?, listLeaves?, listMissions? } }
 *                               → update configuration. (ideal.configure) The API
 *                                  key is ENCRYPTED AT REST (same enc:v1: scheme as
 *                                  the SMS key) and masked on read; the path
 *                                  templates are plain settings (not secrets).
 */
export async function GET() {
  try {
    await requirePerm('ideal.view')
    const settings = await readIdealSettings()
    const row = await db.idealSetting.findUnique({ where: { id: 'ideal' } })
    const [maps, runs, overrides, leaveTypes, conflicts, mapConflicts] = await Promise.all([
      db.idealPersonMap.groupBy({ by: ['status'], _count: { _all: true } }),
      db.idealSyncRun.findMany({ orderBy: { startedAt: 'desc' }, take: 10 }),
      db.idealOverrideLog.count({ where: { resolvedAt: null } }),
      db.leaveType.findMany({ select: { id: true, name: true, isMission: true }, orderBy: { name: 'asc' } }),
      db.idealLeaveLink.findMany({
        where: { status: 'CONFLICT' },
        include: { personnel: { select: { personnelCode: true, firstName: true, lastName: true } } },
        orderBy: { lastSeenAt: 'desc' },
        take: 50,
      }),
      // v1.10.1 (final-audit §10-item16): PERSONNEL mapping conflicts now ride
      // along too (they became resolvable via /api/ideal/resolve { personId }).
      db.idealPersonMap.findMany({
        where: { status: 'CONFLICT' },
        include: { personnel: { select: { personnelCode: true, firstName: true, lastName: true } } },
        orderBy: { lastSeenAt: 'desc' },
        take: 50,
      }),
    ])
    const mapStats: Record<string, number> = {}
    for (const m of maps) mapStats[m.status] = m._count._all
    return NextResponse.json({
      settings: {
        enabled: settings.enabled,
        baseUrl: settings.baseUrl ?? '',
        hasKey: !!settings.apiKey,
        keyUnreadable: !!(row?.apiKeyEnc && secretUnreadable(row.apiKeyEnc)),
        personnelSync: settings.personnelSync,
        leaveSync: settings.leaveSync,
        missionSync: settings.missionSync,
        conflictPolicy: settings.conflictPolicy,
        pollMinutes: settings.pollMinutes,
        lastSyncAt: row?.lastSyncAt ?? null,
        paths: {
          listEmployees: settings.templates.listEmployeesPath ?? '',
          listLeaves: settings.templates.listLeavesPath ?? '',
          listMissions: settings.templates.listMissionsPath ?? '',
        },
        types: {
          leaveTypeId: settings.leaveTypeId ?? '',
          missionTypeId: settings.missionTypeId ?? '',
        },
      },
      // the admin's choice list for the type selectors (real rows only)
      leaveTypes: leaveTypes.map((t) => ({ id: t.id, name: t.name, isMission: t.isMission })),
      // OPEN link conflicts — both sides visible for the admin decision
      // v1.10.1 (§10-item14): the LOCAL side is included too (dates + status of
      // the local leave/mission row) — the decision is now made with both
      // values on screen, not only the Ideal side.
      linkConflicts: await Promise.all(conflicts.map(async (c) => {
        const localRow = c.leaveRequestId
          ? await db.leaveRequest.findUnique({
              where: { id: c.leaveRequestId },
              include: { leaveType: { select: { name: true } } },
            })
          : null
        return {
          id: c.id,
          kind: c.kind,
          externalId: c.externalId,
          personName: `${c.personnel.firstName} ${c.personnel.lastName} (${c.personnel.personnelCode})`,
          idealValue: JSON.parse(c.idealValueJson),
          localValue: localRow
            ? {
                status: localRow.status,
                startDateTime: localRow.startDateTime,
                endDateTime: localRow.endDateTime,
                durationMinutes: localRow.durationMinutes,
                leaveType: localRow.leaveType?.name ?? null,
                deleted: false,
              }
            : { deleted: true, note: 'ردیف محلی حذف شده است (override حذف ثبت شده)' },
        }
      })),
      // v1.10.1 (§10-item16): open PERSONNEL conflicts (resolvable with
      // { personId, decision, note } on the same /api/ideal/resolve endpoint).
      personConflicts: mapConflicts.map((m) => ({
        id: m.id,
        personId: m.personnelId,
        personName: `${m.personnel.firstName} ${m.personnel.lastName} (${m.personnel.personnelCode})`,
        localValue: { firstName: m.personnel.firstName, lastName: m.personnel.lastName },
        idealValue: { name: m.idealName ?? '—' },
      })),
      mapStats,
      runs,
      overrideCount: overrides,
    })
  } catch (err) {
    return fail(err)
  }
}

const PATH_KEYS: Record<string, string> = {
  listEmployees: 'ideal_path_list_employees',
  listLeaves: 'ideal_path_list_leaves',
  listMissions: 'ideal_path_list_missions',
}

// v1.10.0-audit (§2): the LOCAL leave types that receive Ideal rows — the
// admin chooses them (no semantic guesswork about what Ideal's own types mean)
const TYPE_KEYS: Record<string, string> = {
  leaveTypeId: 'ideal_leave_type_id',
  missionTypeId: 'ideal_mission_type_id',
}

export async function PUT(req: NextRequest) {
  try {
    const ctx = await requirePerm('ideal.configure')
    const b = await req.json()
    const data: Record<string, unknown> = {}
    const changed: string[] = []
    if (b.enabled !== undefined) data.enabled = !!b.enabled
    if (b.baseUrl !== undefined) data.baseUrl = String(b.baseUrl).trim() || null
    if (b.apiKey !== undefined && String(b.apiKey) !== '' && String(b.apiKey) !== '•••') {
      data.apiKeyEnc = isEncryptedSecret(String(b.apiKey)) ? String(b.apiKey) : encryptSecret(String(b.apiKey))
      changed.push('apiKey(encrypted)')
    }
    if (b.personnelSync !== undefined) data.personnelSync = !!b.personnelSync
    if (b.leaveSync !== undefined) data.leaveSync = !!b.leaveSync
    if (b.missionSync !== undefined) data.missionSync = !!b.missionSync
    if (b.pollMinutes !== undefined) {
      const n = Number(b.pollMinutes)
      if (!Number.isInteger(n) || n < 0 || n > 1440) throw new ApiError(400, 'بازهٔ polling باید عدد صحیح بین 0 تا 1440 دقیقه باشد')
      data.pollMinutes = n
    }
    if (Object.keys(data).length) {
      await db.idealSetting.upsert({
        where: { id: 'ideal' },
        create: { id: 'ideal', ...data },
        update: data,
      })
      changed.push(...Object.keys(data).filter((k) => k !== 'apiKeyEnc'))
    }
    if (b.paths && typeof b.paths === 'object') {
      for (const [field, key] of Object.entries(PATH_KEYS)) {
        if (b.paths[field] !== undefined) {
          await db.setting.upsert({ where: { id: key }, create: { id: key, value: String(b.paths[field]).trim() }, update: { value: String(b.paths[field]).trim() } })
          changed.push(key)
        }
      }
    }
    // v1.10.0-audit (§2): leave/mission type selection — validated against the
    // REAL rows (a mission type must carry the isMission flag; a leave type
    // must NOT — no silent reinterpretation of either side's semantics)
    if (b.types && typeof b.types === 'object') {
      for (const [field, key] of Object.entries(TYPE_KEYS)) {
        if (b.types[field] === undefined) continue
        const value = String(b.types[field]).trim()
        if (value === '') {
          await db.setting.upsert({ where: { id: key }, create: { id: key, value: '' }, update: { value: '' } })
          changed.push(`${key}(cleared)`)
          continue
        }
        const type = await db.leaveType.findUnique({ where: { id: value } })
        if (!type) throw new ApiError(400, 'نوع مرخصی انتخاب‌شده وجود ندارد')
        if (field === 'missionTypeId' && !type.isMission) throw new ApiError(400, 'نوع مأموریت باید پرچم «مأموریت» داشته باشد')
        if (field === 'leaveTypeId' && type.isMission) throw new ApiError(400, 'مرخصی ایده‌آل باید به یک نوع غیرمأموریتی نگاشت شود')
        await db.setting.upsert({ where: { id: key }, create: { id: key, value }, update: { value } })
        changed.push(key)
      }
    }
    await auditSensitive({
      userId: ctx.user.id, action: 'IDEAL_CONFIGURE', entity: 'IdealSetting', entityId: 'ideal',
      new: { keys: changed }, reason: 'پیکربندی یکپارچه‌سازی ایده‌آل (مقادیر ماسک شدند)', source: 'IDEAL',
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return fail(err)
  }
}
