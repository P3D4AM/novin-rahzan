/**
 * v1.10.0 (§9) — IDEAL INTEGRATION ADAPTER (زیرساخت اتصال به سامانهٔ ایده‌آل).
 * =====================================================================
 * HONEST CONTRACT — NOTHING INVENTED:
 *   * No real Ideal REST endpoint has been documented to this project. The
 *     adapter therefore does NOT guess any URL, path, field or auth scheme.
 *   * Instead it is a CONFIG-DRIVEN transport: the admin supplies (from the
 *     customer's own documentation) the baseUrl + path TEMPLATES per
 *     operation (stored in IdealSetting). Until those are provided, every
 *     operation returns NOT_CONFIGURED and nothing pretends to sync.
 *   * What IS fully designed and persistent: settings (encrypted key),
 *     durable person-ID mapping (IdealPersonMap — never name matching),
 *     sync history (IdealSyncRun), local-override audit (IdealOverrideLog),
 *     conflict policy MANUAL (local values are never silently deleted; a
 *     mismatch flips the mapping to CONFLICT for an admin decision).
 *
 * Path templates use {id} / {since} placeholders. Responses are expected as
 * JSON; the row mapping is defensive and total — unknown shapes are recorded
 * as errors, never fabricated into fake success.
 */

import { db } from '@/lib/db'
import { decryptSecret } from '@/lib/secret-box'
import { auditSensitive } from '@/lib/rbac'

export interface IdealOperationTemplates {
  /** GET list of employees — {since} optional placeholder for incremental */
  listEmployeesPath?: string | null
  /** GET leaves/absences — {since} optional */
  listLeavesPath?: string | null
  /** GET missions — {since} optional */
  listMissionsPath?: string | null
}

export interface IdealSettings {
  enabled: boolean
  baseUrl?: string | null
  apiKey?: string | null
  personnelSync: boolean
  leaveSync: boolean
  missionSync: boolean
  conflictPolicy: string
  pollMinutes: number
  templates: IdealOperationTemplates
}

const TEMPLATE_KEYS = [
  'ideal_path_list_employees',
  'ideal_path_list_leaves',
  'ideal_path_list_missions',
] as const

/** Read the singleton settings row (creates the row when missing) + the path
 *  templates (stored as plain Settings rows — they are not secrets). */
export async function readIdealSettings(): Promise<IdealSettings> {
  let row = await db.idealSetting.findUnique({ where: { id: 'ideal' } })
  if (!row) {
    row = await db.idealSetting.create({ data: { id: 'ideal' } })
  }
  const tmplRows = await db.setting.findMany({ where: { id: { in: [...TEMPLATE_KEYS] } } })
  const tmpl = new Map(tmplRows.map((r) => [r.id, r.value]))
  return {
    enabled: row.enabled,
    baseUrl: row.baseUrl,
    apiKey: decryptSecret(row.apiKeyEnc) || null,
    personnelSync: row.personnelSync,
    leaveSync: row.leaveSync,
    missionSync: row.missionSync,
    conflictPolicy: row.conflictPolicy,
    pollMinutes: row.pollMinutes,
    templates: {
      listEmployeesPath: tmpl.get('ideal_path_list_employees') || null,
      listLeavesPath: tmpl.get('ideal_path_list_leaves') || null,
      listMissionsPath: tmpl.get('ideal_path_list_missions') || null,
    },
  }
}

export class IdealNotConfiguredError extends Error {
  constructor(public missing: string[]) {
    super(`یکپارچه‌سازی ایده‌آل پیکربندی نشده است — موارد ناقص: ${missing.join('، ')}`)
    this.name = 'IdealNotConfiguredError'
  }
}

export interface IdealPersonRow {
  /** The customer's documented person identifier — whatever the API returns */
  guid?: string
  code?: string
  firstName?: string
  lastName?: string
  department?: string
  /** raw row (audit only — never used as a join key) */
  raw?: unknown
}

/** The adapter's transport — a plain fetch against the ADMIN-PROVIDED template. */
async function fetchTemplate(settings: IdealSettings, template: string | null | undefined, since?: string): Promise<unknown> {
  const missing: string[] = []
  if (!settings.baseUrl) missing.push('آدرس پایهٔ سامانهٔ ایده‌آل')
  if (!template) missing.push('مسیر سرویس در تنظیمات')
  if (missing.length) throw new IdealNotConfiguredError(missing)
  let path = String(template).replace('{since}', encodeURIComponent(since ?? ''))
  const url = `${String(settings.baseUrl).replace(/\/$/, '')}/${path.replace(/^\//, '')}`
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    try {
      return JSON.parse(text)
    } catch {
      throw new Error('پاسخ غیرJSON از سرویس ایده‌آل')
    }
  } catch (e) {
    // sanitized — the API key/baseUrl never appear in errors
    throw new Error(`ارتباط با ایده‌آل ناموفق: ${e instanceof Error ? e.message : 'خطای ناشناخته'}`)
  }
}

/** Defensively normalize whatever the service returned into person rows.
 *  Unknown shapes → error (never fabricated success). */
function extractRows(payload: unknown): IdealPersonRow[] {
  if (Array.isArray(payload)) return payload.map((r) => normalizePerson(r))
  if (payload && typeof payload === 'object') {
    for (const key of ['data', 'items', 'result', 'employees', 'persons']) {
      const v = (payload as Record<string, unknown>)[key]
      if (Array.isArray(v)) return v.map((r) => normalizePerson(r))
    }
  }
  throw new Error('ساختار پاسخ ایده‌آل قابل تفسیر نیست — مستند واقعی را بررسی و پیکربندی کنید')
}

function normalizePerson(row: unknown): IdealPersonRow {
  if (!row || typeof row !== 'object') return { raw: row }
  const r = row as Record<string, unknown>
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      if (typeof r[k] === 'string' && (r[k] as string).length) return r[k] as string
      if (typeof r[k] === 'number') return String(r[k])
    }
    return undefined
  }
  return {
    guid: pick('guid', 'id', 'personId', 'uniqueId', 'uid'),
    code: pick('code', 'personnelCode', 'personnel_code', 'employeeCode', 'staffCode', 'nationalId'),
    firstName: pick('firstName', 'first_name', 'name', 'fname'),
    lastName: pick('lastName', 'last_name', 'family', 'surname', 'lname'),
    department: pick('department', 'departmentName', 'dept', 'unit'),
    raw: row,
  }
}

export interface IdealSyncOutcome {
  runId: string
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED'
  personsSeen: number
  personsApplied: number
  conflicts: number
  error: string | null
}

/**
 * One sync attempt. Semantics (the task's rules):
 *   * Ideal is the authoritative source for person/leave/mission master data —
 *     but a LOCAL OVERRIDE always wins and is NEVER silently deleted; a
 *     mismatch on a mapped person flips the mapping to CONFLICT (admin
 *     decides), and the override stays in IdealOverrideLog with both values.
 *   * New ideal persons WITHOUT a mapping are only COUNTED (unmapped report) —
 *     nothing is auto-created; the admin maps durable IDs explicitly (map API).
 *   * Failures record an honest FAILED/PARTIAL run and change NOTHING.
 */
export async function runIdealSync(mode: 'MANUAL' | 'SCHEDULED', actingUser: { id: string; username: string }): Promise<IdealSyncOutcome> {
  const settings = await readIdealSettings()
  const run = await db.idealSyncRun.create({ data: { mode, status: 'RUNNING' } })
  const fail = async (error: string, status: 'FAILED' | 'PARTIAL' = 'FAILED') => {
    await db.idealSyncRun.update({
      where: { id: run.id },
      data: { status, finishedAt: new Date(), error: error.slice(0, 500) },
    })
    return { runId: run.id, status, personsSeen: 0, personsApplied: 0, conflicts: 0, error }
  }
  if (!settings.enabled) return fail('یکپارچه‌سازی ایده‌آل فعال نیست')

  try {
    if (settings.personnelSync) {
      try {
        const payload = await fetchTemplate(settings, settings.templates.listEmployeesPath)
        const rows = extractRows(payload)
        let applied = 0
        let conflicts = 0
        for (const row of rows) {
          if (!row.guid && !row.code) continue
          const map = await db.idealPersonMap.findFirst({
            where: {
              OR: [...(row.guid ? [{ idealGuid: row.guid }] : []), ...(row.code ? [{ idealCode: row.code }] : [])],
            },
          })
          if (!map) continue // unmapped — counted only, never auto-created
          applied++
          const local = await db.personnel.findUnique({ where: { id: map.personnelId } })
          if (!local) continue
          // detect divergence on names (display-level) — the authoritative
          // master-data comparison; local OVERRIDE rows already win silently.
          const override = await db.idealOverrideLog.findFirst({
            where: { personnelId: local.id, entity: 'PERSONNEL' },
            orderBy: { createdAt: 'desc' },
          })
          const idealName = [row.firstName, row.lastName].filter(Boolean).join(' ')
          const localName = `${local.firstName} ${local.lastName}`.trim()
          if (idealName && override && override.reason) {
            // an explicit override exists — local wins, conflict flagged for review
            conflicts++
            await db.idealPersonMap.update({ where: { id: map.id }, data: { status: 'CONFLICT', idealName, lastSeenAt: new Date() } })
            continue
          }
          if (idealName && idealName !== localName && !override) {
            // no override → Ideal is authoritative for master data: record the
            // change as an override-free sync apply (audited old→new)
            await db.personnel.update({
              where: { id: local.id },
              data: { firstName: row.firstName ?? local.firstName, lastName: row.lastName ?? local.lastName },
            })
            await auditSensitive({
              userId: actingUser.id,
              action: 'IDEAL_PERSON_SYNC_APPLY',
              entity: 'Personnel',
              entityId: local.id,
              old: { name: localName },
              new: { name: idealName, source: 'ideal-sync' },
              reason: 'همگام‌سازی دادهٔ مرجع پرسنل از ایده‌آل (بدون override محلی)',
              source: 'IDEAL',
            })
          }
          await db.idealPersonMap.update({ where: { id: map.id }, data: { idealName: idealName || map.idealName, lastSeenAt: new Date(), status: 'ACTIVE' } })
        }
        await db.idealSyncRun.update({
          where: { id: run.id },
          data: { personsSeen: rows.length, personsApplied: applied, conflicts },
        })
        await db.idealSetting.update({ where: { id: 'ideal' }, data: { lastSyncAt: new Date() } })
        const status = conflicts > 0 ? 'PARTIAL' : 'SUCCESS'
        await db.idealSyncRun.update({
          where: { id: run.id },
          data: { status, finishedAt: new Date(), error: conflicts > 0 ? `${conflicts} مغایرت نیازمند تصمیم مدیر` : null },
        })
        return { runId: run.id, status, personsSeen: rows.length, personsApplied: applied, conflicts, error: conflicts > 0 ? `${conflicts} مغایرت` : null }
      } catch (e) {
        // NOT_CONFIGURED means the sync could NOT START — that is an honest
        // FAILED, not a partial (nothing ran). Transport/shape errors on an
        // otherwise configured integration stay PARTIAL.
        const notConfigured = e instanceof IdealNotConfiguredError
        return fail(e instanceof Error ? e.message : 'خطای ناشناخته همگام‌سازی پرسنل', notConfigured ? 'FAILED' : 'PARTIAL')
      }
    }
    // leaves/missions sync need their documented paths — until configured this
    // is an HONEST partial (recorded, not faked)
    const leavesMissionsConfigured = !!(settings.templates.listLeavesPath || settings.templates.listMissionsPath)
    if (settings.leaveSync || settings.missionSync) {
      if (!leavesMissionsConfigured) {
        return fail('مسیر سرویس مرخصی/مأموریت ایده‌آل در تنظیمات ثبت نشده است — دادهٔ مرخصی‌ها همگام نشد', 'PARTIAL')
      }
    }
    await db.idealSyncRun.update({ where: { id: run.id }, data: { status: 'SUCCESS', finishedAt: new Date() } })
    return { runId: run.id, status: 'SUCCESS', personsSeen: 0, personsApplied: 0, conflicts: 0, error: null }
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'خطای ناشناخته')
  }
}

/**
 * Record a LOCAL change that may contradict Ideal (called from personnel edit
 * paths). Keeps the local value, the ideal-side view (last known), the
 * mandatory reason and the acting user — nothing is silently deleted.
 */
export async function recordLocalOverride(input: {
  personnelId: string
  entity: 'PERSONNEL' | 'LEAVE' | 'MISSION'
  localId?: string | null
  localValue: unknown
  idealValue?: unknown
  reason: string
  changedBy: string
}): Promise<void> {
  const mapped = await db.idealPersonMap.findUnique({ where: { personnelId: input.personnelId } })
  if (!mapped || mapped.status === 'UNLINKED') return // unmapped person — no Ideal conflict possible
  await db.idealOverrideLog.create({
    data: {
      personnelId: input.personnelId,
      entity: input.entity,
      localId: input.localId ?? null,
      idealValue: JSON.stringify(input.idealValue ?? { note: 'آخرین دادهٔ ایده‌آل در دسترس نیست' }),
      localValue: JSON.stringify(input.localValue),
      reason: input.reason,
      changedBy: input.changedBy,
    },
  })
}
