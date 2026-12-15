/**
 * v1.10.0-audit (§2) — IDEAL INTEGRATION ADAPTER (همگام‌سازی واقعی و مستقل).
 * =====================================================================
 * HONEST CONTRACT — NOTHING INVENTED:
 *   * No real Ideal REST endpoint has been documented to this project. The
 *     adapter is CONFIG-DRIVEN: the admin supplies (from the customer's own
 *     documentation) the baseUrl + path templates per operation. Until then
 *     every enabled operation reports NOT_CONFIGURED naming its missing
 *     pieces — nothing pretends to sync and no SUCCESS is ever recorded for
 *     unconfigured or unexecuted work.
 *   * The THREE operations (personnel / leave / mission) run INDEPENDENTLY:
 *     each has its own transport attempt, its own validation, its own error
 *     recording, and a failure of one never prevents the others from running
 *     (the old code's personnel-block early-return is gone).
 *   * Leave/mission rows are fetched FOR REAL, HTTP-checked, shape-validated
 *     (unknown shapes are row errors, never fabricated), mapped via the
 *     DURABLE IdealPersonMap (never name matching), applied IDEMPOTENTLY via
 *     the IdealLeaveLink (kind+externalId), with change/cancellation detection,
 *     re-calculation of the affected attendance ranges, and per-run audit of
 *     every apply (old→new).
 *   * OVERRIDES ALWAYS WIN: a local change recorded in IdealOverrideLog
 *     (entity LEAVE/MISSION + localId, or PERSONNEL) makes the sync flag
 *     CONFLICT for an admin decision — the local value is never overwritten or
 *     deleted, the Ideal value is kept visible (link.idealValueJson /
 *     map.idealName), and both sides' provenance is auditable.
 *   * Status mapping is a CLOSED table — unknown Ideal statuses are row
 *     errors (PARTIAL), never guessed into APPROVED.
 *
 * Transport is injectable (fetchImpl, like the SMS client) so the mock
 * transport tests prove the real request/response path end-to-end.
 */

import { db } from '@/lib/db'
import { decryptSecret } from '@/lib/secret-box'
import { auditSensitive } from '@/lib/rbac'
import { parseInstantParam, parseDayParam, tehranDayWindowOfMarker, dayMarkerOf, addDaysMarker } from '@/lib/time'
import { recalcRange } from '@/lib/attendance'

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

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
  /** local LeaveType.id that receives Ideal LEAVE rows (admin-configured) */
  leaveTypeId: string | null
  /** local LeaveType.id (isMission=true) that receives Ideal MISSION rows */
  missionTypeId: string | null
}

const TEMPLATE_KEYS = [
  'ideal_path_list_employees',
  'ideal_path_list_leaves',
  'ideal_path_list_missions',
] as const

const TYPE_KEYS = ['ideal_leave_type_id', 'ideal_mission_type_id'] as const

/** Read the singleton settings row (creates the row when missing) + the path
 *  templates and local leave/mission types (plain Settings rows — not secrets). */
export async function readIdealSettings(): Promise<IdealSettings> {
  let row = await db.idealSetting.findUnique({ where: { id: 'ideal' } })
  if (!row) {
    row = await db.idealSetting.create({ data: { id: 'ideal' } })
  }
  const rows = await db.setting.findMany({ where: { id: { in: [...TEMPLATE_KEYS, ...TYPE_KEYS] } } })
  const s = new Map(rows.map((r) => [r.id, r.value]))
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
      listEmployeesPath: s.get('ideal_path_list_employees') || null,
      listLeavesPath: s.get('ideal_path_list_leaves') || null,
      listMissionsPath: s.get('ideal_path_list_missions') || null,
    },
    leaveTypeId: s.get('ideal_leave_type_id') || null,
    missionTypeId: s.get('ideal_mission_type_id') || null,
  }
}

export class IdealNotConfiguredError extends Error {
  constructor(public missing: string[]) {
    super(`یکپارچه‌سازی ایده‌آل پیکربندی نشده است — موارد ناقص: ${missing.join('، ')}`)
    this.name = 'IdealNotConfiguredError'
  }
}

/* ------------------------------------------------------------------ */
/* Transport — injectable, retried once on network/5xx, never on 4xx   */
/* ------------------------------------------------------------------ */

export type IdealFetch = typeof fetch

export interface IdealTransportOptions {
  fetchImpl?: IdealFetch
  timeoutMs?: number
  /** delay before the single retry of a network/5xx failure (test speed-up) */
  retryDelayMs?: number
  /** mutable counter — incremented on EVERY real transport attempt so
   *  tests can prove the retry actually re-issued the request (≥2 attempts) */
  attempts?: { n: number }
}

/** One attempt result — used by the retry wrapper. */
interface AttemptOutcome {
  ok: boolean
  status: number
  text: string
}

async function fetchTemplate(
  settings: IdealSettings,
  template: string | null | undefined,
  opts: IdealTransportOptions = {},
  since?: string,
): Promise<unknown> {
  const missing: string[] = []
  if (!settings.baseUrl) missing.push('آدرس پایهٔ سامانهٔ ایده‌آل')
  if (!template) missing.push('مسیر سرویس در تنظیمات')
  if (missing.length) throw new IdealNotConfiguredError(missing)
  const doFetch = opts.fetchImpl ?? fetch
  let path = String(template).replace('{since}', encodeURIComponent(since ?? ''))
  const url = `${String(settings.baseUrl).replace(/\/$/, '')}/${path.replace(/^\//, '')}`
  const countAttempt = () => { if (opts.attempts) opts.attempts.n++ }
  const attempt = async (): Promise<AttemptOutcome> => {
    countAttempt()
    const res = await doFetch(url, {
      headers: {
        Accept: 'application/json',
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    })
    return { ok: res.ok, status: res.status, text: await res.text() }
  }
  let first: AttemptOutcome
  try {
    first = await attempt()
  } catch (e) {
    // network/timeout error → ONE retry (a transient outage must not flip the
    // whole op to FAILED without a second try)
    if (e instanceof IdealNotConfiguredError) throw e
    await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 500))
    try {
      first = await attempt()
    } catch (e2) {
      // sanitized — the API key/baseUrl never appear in errors
      throw new Error(`ارتباط با ایده‌آل ناموفق: ${e2 instanceof Error ? e2.message : 'خطای ناشناخته'}`)
    }
  }
  if (!first.ok && first.status >= 500) {
    // 5xx → one retry; 4xx → never (a client error is permanent)
    await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 500))
    first = await attempt().catch((e) => {
      throw new Error(`ارتباط با ایده‌آل ناموفق: ${e instanceof Error ? e.message : 'خطای ناشناخته'}`)
    })
  }
  if (!first.ok) throw new Error(`HTTP ${first.status}`)
  try {
    return JSON.parse(first.text)
  } catch {
    throw new Error('پاسخ غیرJSON از سرویس ایده‌آل')
  }
}

/* ------------------------------------------------------------------ */
/* Row normalization — defensive and total                             */
/* ------------------------------------------------------------------ */

export interface IdealPersonRow {
  guid?: string
  code?: string
  firstName?: string
  lastName?: string
  department?: string
  raw?: unknown
}

export interface IdealSpanRow {
  externalId: string
  personGuid?: string
  personCode?: string
  startIso?: string
  endIso?: string
  statusRaw?: string
  reason?: string | null
  raw?: unknown
}

function pickFrom(r: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = r[k]
    if (typeof v === 'string' && v.length) return v
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return undefined
}

/** Defensively normalize whatever the service returned into person rows.
 *  Unknown shapes → error (never fabricated success). */
function extractRows(payload: unknown, wrapperKeys: string[]): unknown[] {
  if (Array.isArray(payload)) return payload
  if (payload && typeof payload === 'object') {
    for (const key of wrapperKeys) {
      const v = (payload as Record<string, unknown>)[key]
      if (Array.isArray(v)) return v
    }
  }
  throw new Error('ساختار پاسخ ایده‌آل قابل تفسیر نیست — مستند واقعی را بررسی و پیکربندی کنید')
}

function normalizePerson(row: unknown): IdealPersonRow {
  if (!row || typeof row !== 'object') return { raw: row }
  const r = row as Record<string, unknown>
  return {
    guid: pickFrom(r, ['guid', 'id', 'personId', 'uniqueId', 'uid']),
    code: pickFrom(r, ['code', 'personnelCode', 'personnel_code', 'employeeCode', 'staffCode', 'nationalId']),
    firstName: pickFrom(r, ['firstName', 'first_name', 'name', 'fname']),
    lastName: pickFrom(r, ['lastName', 'last_name', 'family', 'surname', 'lname']),
    department: pickFrom(r, ['department', 'departmentName', 'dept', 'unit']),
    raw: row,
  }
}

/** Validate + normalize one leave/mission row. Errors are descriptive and
 *  counted — a bad row NEVER becomes a fabricated success. */
function normalizeSpanRow(kind: 'LEAVE' | 'MISSION', row: unknown): { ok: true; row: IdealSpanRow } | { ok: false; error: string } {
  if (!row || typeof row !== 'object') return { ok: false, error: `${kind}: ردیف غیرشیئی` }
  const r = row as Record<string, unknown>
  const externalId = pickFrom(r, ['id', 'guid', 'requestId', 'leaveId', 'missionId', 'requestGuid', 'rowId'])
  if (!externalId) return { ok: false, error: `${kind}: ردیف بدون شناسهٔ یکتا` }
  const personGuid = pickFrom(r, ['personGuid', 'employeeGuid', 'staffGuid', 'guid', 'uid', 'personId', 'employeeId', 'staffId'])
  const personCode = pickFrom(r, ['personnelCode', 'personCode', 'employeeCode', 'staffCode', 'nationalId', 'code'])
  if (!personGuid && !personCode) return { ok: false, error: `${kind}: ردیف بدون شناسهٔ پرسنل` }
  const startIso = pickFrom(r, ['startDateTime', 'startDate', 'from', 'fromDate', 'start', 'start_date', 'fromDateTime'])
  const endIso = pickFrom(r, ['endDateTime', 'endDate', 'to', 'toDate', 'end', 'end_date', 'toDateTime'])
  if (!startIso || !endIso) return { ok: false, error: `${kind}: ردیف بدون بازهٔ زمانی` }
  const statusRaw = pickFrom(r, ['status', 'state', 'approvalStatus', 'requestStatus'])
  if (!statusRaw) return { ok: false, error: `${kind}: ردیف بدون وضعیت` }
  return {
    ok: true,
    row: {
      externalId,
      personGuid,
      personCode,
      startIso,
      endIso,
      statusRaw,
      reason: pickFrom(r, ['reason', 'description', 'title', 'note']) ?? null,
      raw: row,
    },
  }
}

/** CLOSED status table — unknown values are row errors, never guessed. */
const IDEAL_STATUS_MAP: Record<string, 'APPROVED' | 'PENDING' | 'REJECTED' | 'CANCELLED'> = {
  APPROVED: 'APPROVED', CONFIRMED: 'APPROVED', ACCEPTED: 'APPROVED', APPROVAL: 'APPROVED',
  PENDING: 'PENDING', WAITING: 'PENDING', SUBMITTED: 'PENDING', WAITING_APPROVAL: 'PENDING', IN_PROGRESS: 'PENDING',
  REJECTED: 'REJECTED', DENIED: 'REJECTED', DECLINED: 'REJECTED',
  CANCELLED: 'CANCELLED', CANCELED: 'CANCELLED', REVOKED: 'CANCELLED', DELETED: 'CANCELLED',
}

function mapIdealStatus(raw: string): 'APPROVED' | 'PENDING' | 'REJECTED' | 'CANCELLED' | null {
  return IDEAL_STATUS_MAP[String(raw).trim().toUpperCase()] ?? null
}

/** Parse an Ideal boundary value: a full ISO instant (explicit timezone) is
 *  used verbatim; a DATE-ONLY `YYYY-MM-DD` is the Tehran wall-clock midnight
 *  of that day (the documented business meaning of a date-only boundary —
 *  never a host-local `new Date`, never a guess). Anything else → null. */
function parseIdealInstant(raw: string | undefined): Date | null {
  if (!raw) return null
  const full = parseInstantParam(raw)
  if (full) return full
  const day = parseDayParam(raw)
  if (day) return tehranDayWindowOfMarker(day).start
  return null
}

/* ------------------------------------------------------------------ */
/* Per-operation results                                               */
/* ------------------------------------------------------------------ */

export type IdealOpStatus = 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'NOT_CONFIGURED' | 'SKIPPED'

export interface IdealSyncOpResult {
  status: IdealOpStatus
  seen: number
  applied: number
  conflicts: number
  /** rows whose person is not mapped — counted, never auto-created */
  unmapped: number
  /** rows that failed validation — recorded, never fabricated */
  rowErrors: number
  /** transport attempts actually performed (≥2 proves the retry ran) */
  attempts: number
  error: string | null
}

const emptyOp = (status: IdealOpStatus, error: string | null = null): IdealSyncOpResult => ({
  status, seen: 0, applied: 0, conflicts: 0, unmapped: 0, rowErrors: 0, attempts: 0, error,
})

export interface IdealSyncOutcome {
  runId: string
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'NOT_CONFIGURED'
  personsSeen: number
  personsApplied: number
  leavesSeen: number
  leavesApplied: number
  missionsSeen: number
  missionsApplied: number
  conflicts: number
  error: string | null
  ops: {
    personnel: IdealSyncOpResult
    leave: IdealSyncOpResult
    mission: IdealSyncOpResult
  }
}

/* ------------------------------------------------------------------ */
/* Operation: personnel master data                                   */
/* ------------------------------------------------------------------ */

/** v1.10.1 (final-audit §10-item6): per-op INCREMENTAL WATERMARKS.
 * The {since} template placeholder is filled with the ISO time of the last
 * SUCCESSFUL fetch (a Setting key per op) — an endpoint that supports
 * incremental retrieval receives it; a template without {since} is a full
 * fetch + idempotent apply, exactly as before. A FAILED row-level outcome
 * never advances the watermark (the same rows are refetched next run). */
const WM_KEYS = { personnel: 'ideal_wm_personnel', leave: 'ideal_wm_leave', mission: 'ideal_wm_mission' } as const

async function readWatermark(key: string): Promise<string | undefined> {
  try {
    const row = await db.setting.findUnique({ where: { id: key } })
    return row?.value || undefined
  } catch {
    return undefined
  }
}

async function writeWatermark(key: string): Promise<void> {
  try {
    const now = new Date().toISOString()
    await db.setting.upsert({ where: { id: key }, create: { id: key, value: now }, update: { value: now } })
  } catch {
    /* the watermark is an optimization — a failed write degrades to a full fetch */
  }
}

async function syncPersonnelOp(settings: IdealSettings, actingUser: { id: string; username: string }, opts: IdealTransportOptions): Promise<IdealSyncOpResult> {
  const since = await readWatermark(WM_KEYS.personnel)
  const payload = await fetchTemplate(settings, settings.templates.listEmployeesPath, opts, since)
  const rows = extractRows(payload, ['data', 'items', 'result', 'employees', 'persons']).map((r) => normalizePerson(r))
  let applied = 0
  let conflicts = 0
  let unmapped = 0
  const rowErrors: string[] = []
  for (const row of rows) {
    if (!row.guid && !row.code) { rowErrors.push('ردیف پرسنل بدون شناسه'); continue }
    const map = await db.idealPersonMap.findFirst({
      where: {
        AND: [
          { OR: [...(row.guid ? [{ idealGuid: row.guid }] : []), ...(row.code ? [{ idealCode: row.code }] : [])] },
          // v1.10.1 (final-audit §10): UNLINKED maps are deliberately severed —
          // an unlinked mapping must NOT apply Ideal data anymore (the resolve
          // UI's UNLINKED outcome now means what it says).
          { status: { in: ['ACTIVE', 'CONFLICT'] } },
        ],
      },
    })
    if (!map) { unmapped++; continue } // unmapped — counted (v1.10.1), never auto-created
    applied++
    const local = await db.personnel.findUnique({ where: { id: map.personnelId } })
    if (!local) continue
    const override = await db.idealOverrideLog.findFirst({
      where: { personnelId: local.id, entity: 'PERSONNEL', resolvedAt: null },
      orderBy: { createdAt: 'desc' },
    })
    const idealName = [row.firstName, row.lastName].filter(Boolean).join(' ')
    if (idealName && override && override.reason) {
      // an explicit override exists — local wins, conflict flagged for review
      conflicts++
      await db.idealPersonMap.update({ where: { id: map.id }, data: { status: 'CONFLICT', idealName, lastSeenAt: new Date() } })
      // v1.10.1 (final-audit §10-items12/14/16): the conflict is AUDITED at raise
      // time (parity with span conflicts) and the OPEN override's Ideal side is
      // BACKFILLED with the fetched row — both values genuinely comparable.
      if (override.idealValue && typeof override.idealValue === 'string' && override.idealValue.includes('در دسترس نیست')) {
        await db.idealOverrideLog.update({
          where: { id: override.id },
          data: { idealValue: JSON.stringify({ firstName: row.firstName ?? '', lastName: row.lastName ?? '', department: row.department ?? null, source: 'ideal-sync' }) },
        }).catch(() => {})
      }
      await auditSensitive({
        userId: actingUser.id,
        action: 'IDEAL_PERSONNEL_CONFLICT',
        entity: 'IdealPersonMap',
        entityId: map.id,
        old: { localName: `${local.firstName} ${local.lastName}`.trim(), status: map.status },
        new: { idealName, status: 'CONFLICT' },
        reason: 'مغایرت دادهٔ پرسنل ایده‌آل با اصلاح محلی — نیازمند تصمیم مدیر',
        source: 'IDEAL',
      }).catch(() => {})
      continue
    }
    if (idealName && idealName !== `${local.firstName} ${local.lastName}`.trim() && !override) {
      // no override → Ideal is authoritative for master data: record the
      // change as an override-free sync apply (audited old→new)
      const localName = `${local.firstName} ${local.lastName}`.trim()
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
  const status: IdealOpStatus = conflicts > 0 ? 'PARTIAL' : rowErrors.length && applied === 0 ? 'FAILED' : rowErrors.length ? 'PARTIAL' : 'SUCCESS'
  // v1.10.1 (§10-item6): a successful (or partially successful) fetch advances
  // the {since} watermark — a row-level FAILED outcome does NOT (refetch next run).
  if (status === 'SUCCESS' || status === 'PARTIAL') await writeWatermark(WM_KEYS.personnel)
  return {
    status,
    seen: rows.length,
    applied,
    conflicts,
    unmapped,
    rowErrors: rowErrors.length,
    attempts: opts.attempts?.n ?? 0,
    error: conflicts > 0 || rowErrors.length
      ? [conflicts > 0 ? `${conflicts} مغایرت نیازمند تصمیم مدیر` : '', ...rowErrors.slice(0, 3)].filter(Boolean).join('؛ ') || null
      : null,
  }
}

/* ------------------------------------------------------------------ */
/* Operation: leave / mission spans (real fetch, idempotent apply)     */
/* ------------------------------------------------------------------ */

interface SpanApplyPlan {
  kind: 'LEAVE' | 'MISSION'
  externalId: string
  personId: string
  status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'CANCELLED'
  start: Date
  end: Date
  reason: string | null
  canonical: string
}

async function resolveSpanPerson(row: IdealSpanRow): Promise<string | null> {
  const map = await db.idealPersonMap.findFirst({
    where: {
      AND: [
        {
          OR: [
            ...(row.personGuid ? [{ idealGuid: row.personGuid }] : []),
            ...(row.personCode ? [{ idealCode: row.personCode }] : []),
          ],
        },
        // v1.10.1 (final-audit §10): UNLINKED maps are severed for span
        // resolution too — consistent with the personnel op and the UI.
        { status: { in: ['ACTIVE', 'CONFLICT'] } },
      ],
    },
  })
  return map?.personnelId ?? null
}

function canonicalSpan(kind: 'LEAVE' | 'MISSION', externalId: string, personId: string, status: string, start: Date, end: Date, reason: string | null): string {
  return JSON.stringify({ kind, externalId, personId, status, start: start.toISOString(), end: end.toISOString(), reason })
}

/** Apply one validated Ideal span row idempotently. Returns the recalc window
 *  (or null when nothing changed / conflict raised). */
async function applySpanRow(kind: 'LEAVE' | 'MISSION', plan: SpanApplyPlan, leaveTypeId: string, actingUser: { id: string; username: string }): Promise<{ changed: boolean; conflict: boolean; oldStatus: string | null }> {
  const link = await db.idealLeaveLink.findUnique({ where: { kind_externalId: { kind, externalId: plan.externalId } } })
  if (!link) {
    // first sight — create the local row + the durable link
    const durationMinutes = Math.max(0, Math.round((plan.end.getTime() - plan.start.getTime()) / 60000))
    const created = await db.leaveRequest.create({
      data: {
        personId: plan.personId,
        leaveTypeId,
        kind: durationMinutes < 1440 ? 'HOURLY' : 'DAILY',
        startDateTime: plan.start,
        endDateTime: plan.end,
        durationMinutes,
        reason: plan.reason,
        status: plan.status,
        decisionNote: `ایده‌آل (${kind === 'MISSION' ? 'مأموریت' : 'مرخصی'})`,
      },
    })
    await db.idealLeaveLink.create({
      data: {
        kind,
        externalId: plan.externalId,
        personnelId: plan.personId,
        leaveRequestId: created.id,
        idealValueJson: plan.canonical,
        lastIdealStatus: plan.status,
        status: 'ACTIVE',
        lastSeenAt: new Date(),
      },
    })
    await auditSensitive({
      userId: actingUser.id,
      action: kind === 'MISSION' ? 'IDEAL_MISSION_APPLY' : 'IDEAL_LEAVE_APPLY',
      entity: 'LeaveRequest',
      entityId: created.id,
      new: { externalId: plan.externalId, status: plan.status, start: plan.start.toISOString(), end: plan.end.toISOString(), personId: plan.personId },
      reason: `اعمال ${kind === 'MISSION' ? 'مأموریت' : 'مرخصی'} از ایده‌آل (نگاشت پایدار شناسه)`,
      source: 'IDEAL',
    })
    return { changed: true, conflict: false, oldStatus: null }
  }

  // seen before — resolve the local row and ANY OPEN override by the link's
  // local row id (the override survives even if the local row was DELETED —
  // a local delete is an admin decision the sync must never resurrect)
  const local = link.leaveRequestId ? await db.leaveRequest.findUnique({ where: { id: link.leaveRequestId } }) : null
  const override = link.leaveRequestId
    ? await db.idealOverrideLog.findFirst({ where: { personnelId: plan.personId, entity: kind, localId: link.leaveRequestId, resolvedAt: null } })
    : null
  const now = new Date()

  // local OVERRIDE stands — never overwrite; raise/keep CONFLICT for the
  // admin. This fires even when the Ideal payload is unchanged (the divergence
  // is LOCAL-vs-Ideal, not new-payload-vs-old).
  if (override && override.reason) {
    if (link.status !== 'CONFLICT' || link.idealValueJson !== plan.canonical) {
      await db.idealLeaveLink.update({
        where: { id: link.id },
        data: { status: 'CONFLICT', idealValueJson: plan.canonical, lastIdealStatus: plan.status, lastSeenAt: now },
      })
    }
    await auditSensitive({
      userId: actingUser.id,
      action: kind === 'MISSION' ? 'IDEAL_MISSION_CONFLICT' : 'IDEAL_LEAVE_CONFLICT',
      entity: 'IdealLeaveLink',
      entityId: link.id,
      old: { local: local ? { status: local.status, start: local.startDateTime.toISOString(), end: local.endDateTime.toISOString() } : { deleted: true } },
      new: { ideal: { status: plan.status, start: plan.start.toISOString(), end: plan.end.toISOString() } },
      reason: 'مغایرت مقدار محلی (override ثبت‌شده) با ایده‌آل — تصمیم مدیر لازم است',
      source: 'IDEAL',
    })
    return { changed: false, conflict: true, oldStatus: local?.status ?? null }
  }

  // no override — idempotent no-op when the Ideal payload is the SAME one the
  // link already recorded (and acknowledged, e.g. after a KEEP_LOCAL decision)
  // and the local row still exists. The local row's own drift from the Ideal
  // value is exactly what an admin may have decided to keep.
  if (link.idealValueJson === plan.canonical && link.status === 'ACTIVE' && local) {
    await db.idealLeaveLink.update({ where: { id: link.id }, data: { lastSeenAt: now } })
    return { changed: false, conflict: false, oldStatus: local.status }
  }

  // no override → Ideal is authoritative: create (if the local row vanished
  // without any recorded decision), update the span, record old→new, keep the
  // link ACTIVE
  const durationMinutes = Math.max(0, Math.round((plan.end.getTime() - plan.start.getTime()) / 60000))
  let target = local
  if (!target) {
    target = await db.leaveRequest.create({
      data: {
        personId: plan.personId,
        leaveTypeId,
        kind: durationMinutes < 1440 ? 'HOURLY' : 'DAILY',
        startDateTime: plan.start,
        endDateTime: plan.end,
        durationMinutes,
        reason: plan.reason,
        status: plan.status,
        decisionNote: `ایده‌آل (${kind === 'MISSION' ? 'مأموریت' : 'مرخصی'})`,
      },
    })
  } else {
    await db.leaveRequest.update({
      where: { id: target.id },
      data: {
        startDateTime: plan.start,
        endDateTime: plan.end,
        durationMinutes,
        status: plan.status,
        reason: plan.reason ?? target.reason,
      },
    })
  }
  await db.idealLeaveLink.update({
    where: { id: link.id },
    data: {
      leaveRequestId: target.id,
      idealValueJson: plan.canonical,
      lastIdealStatus: plan.status,
      status: 'ACTIVE',
      lastSeenAt: now,
    },
  })
  await auditSensitive({
    userId: actingUser.id,
    action: kind === 'MISSION' ? 'IDEAL_MISSION_APPLY' : 'IDEAL_LEAVE_APPLY',
    entity: 'LeaveRequest',
    entityId: target.id,
    old: local ? { status: local.status, start: local.startDateTime.toISOString(), end: local.endDateTime.toISOString() } : { recreated: true },
    new: { externalId: plan.externalId, status: plan.status, start: plan.start.toISOString(), end: plan.end.toISOString() },
    reason: `به‌روزرسانی ${kind === 'MISSION' ? 'مأموریت' : 'مرخصی'} از ایده‌آل (بدون override محلی)`,
    source: 'IDEAL',
  })
  return { changed: true, conflict: false, oldStatus: local?.status ?? null }
}

async function syncSpanOp(
  kind: 'LEAVE' | 'MISSION',
  settings: IdealSettings,
  actingUser: { id: string; username: string },
  opts: IdealTransportOptions,
): Promise<IdealSyncOpResult> {
  const path = kind === 'LEAVE' ? settings.templates.listLeavesPath : settings.templates.listMissionsPath
  const typeId = kind === 'LEAVE' ? settings.leaveTypeId : settings.missionTypeId
  const missing: string[] = []
  if (!path) missing.push('مسیر سرویس در تنظیمات')
  if (!typeId) missing.push(kind === 'LEAVE' ? 'نوع مرخصی محلی برای ایده‌آل' : 'نوع مأموریت محلی برای ایده‌آل')
  if (missing.length) throw new IdealNotConfiguredError(missing)

  // the configured local type must still exist and (missions) really be one
  const type = await db.leaveType.findUnique({ where: { id: String(typeId) } })
  if (!type) throw new IdealNotConfiguredError([kind === 'LEAVE' ? 'نوع مرخصی محلی (حذف شده — دوباره انتخاب کنید)' : 'نوع مأموریت محلی (حذف شده — دوباره انتخاب کنید)'])
  if (kind === 'MISSION' && !type.isMission) throw new IdealNotConfiguredError(['نوع مأموریت محلی باید پرچم «مأموریت» داشته باشد'])

  const wmKey = kind === 'LEAVE' ? WM_KEYS.leave : WM_KEYS.mission
  const since = await readWatermark(wmKey)
  const payload = await fetchTemplate(settings, path, opts, since)
  const rawRows = extractRows(payload, kind === 'LEAVE' ? ['data', 'items', 'result', 'leaves', 'absences', 'requests'] : ['data', 'items', 'result', 'missions', 'requests'])
  let applied = 0
  let conflicts = 0
  let unmapped = 0
  const rowErrors: string[] = []
  const recalcPeople = new Map<string, { from: Date; to: Date }>()

  for (const raw of rawRows) {
    const norm = normalizeSpanRow(kind, raw)
    if (!norm.ok) { rowErrors.push(norm.error); continue }
    const status = mapIdealStatus(String(norm.row.statusRaw))
    if (!status) { rowErrors.push(`${kind}: وضعیت ناشناخته «${String(norm.row.statusRaw).slice(0, 40)}»`); continue }
    const start = parseIdealInstant(norm.row.startIso)
    const end = parseIdealInstant(norm.row.endIso)
    if (!start || !end || end < start) { rowErrors.push(`${kind}: بازهٔ زمانی نامعتبر`); continue }
    const personId = await resolveSpanPerson(norm.row)
    if (!personId) { unmapped++; continue }
    const plan: SpanApplyPlan = {
      kind,
      externalId: norm.row.externalId,
      personId,
      status,
      start,
      end,
      reason: norm.row.reason ?? null,
      canonical: canonicalSpan(kind, norm.row.externalId, personId, status, start, end, norm.row.reason ?? null),
    }
    const res = await applySpanRow(kind, plan, type.id, actingUser)
    if (res.conflict) conflicts++
    if (res.changed) {
      applied++
      // re-calc the AFFECTED range (engine is idempotent; over-cover adjacent
      // days by one so night-shift attribution is never stale)
      if (status === 'APPROVED' || res.oldStatus === 'APPROVED') {
        const from = addDaysMarker(dayMarkerOf(start), -1)
        const to = addDaysMarker(dayMarkerOf(end), 1)
        const prev = recalcPeople.get(personId)
        if (!prev || from < prev.from || to > prev.to) {
          recalcPeople.set(personId, {
            from: !prev || from < prev.from ? from : prev.from,
            to: !prev || to > prev.to ? to : prev.to,
          })
        }
      }
    }
  }

  for (const [personId, w] of recalcPeople) {
    await recalcRange([personId], w.from, w.to)
  }

  const status: IdealOpStatus = rowErrors.length && applied === 0 && conflicts === 0
    ? 'FAILED'
    : rowErrors.length || conflicts
      ? 'PARTIAL'
      : 'SUCCESS'
  // v1.10.1 (§10-item6): advance the {since} watermark only when the fetch
  // produced a usable outcome (SUCCESS/PARTIAL); a row-level FAILED refetches.
  if (status === 'SUCCESS' || status === 'PARTIAL') await writeWatermark(wmKey)
  return {
    status,
    seen: rawRows.length,
    applied,
    conflicts,
    unmapped,
    rowErrors: rowErrors.length,
    attempts: opts.attempts?.n ?? 0,
    error: rowErrors.length || conflicts
      ? [conflicts ? `${conflicts} مغایرت نیازمند تصمیم مدیر` : '', ...rowErrors.slice(0, 3)].filter(Boolean).join('؛ ') || null
      : null,
  }
}

/* ------------------------------------------------------------------ */
/* The sync run — three INDEPENDENT operations, honest overall status  */
/* ------------------------------------------------------------------ */

export async function runIdealSync(
  mode: 'MANUAL' | 'SCHEDULED',
  actingUser: { id: string; username: string },
  opts: IdealTransportOptions = {},
): Promise<IdealSyncOutcome> {
  const settings = await readIdealSettings()
  const run = await db.idealSyncRun.create({ data: { mode, status: 'RUNNING' } })

  const finish = async (
    status: IdealSyncOutcome['status'],
    ops: IdealSyncOutcome['ops'],
    error: string | null,
  ): Promise<IdealSyncOutcome> => {
    const conflicts = ops.personnel.conflicts + ops.leave.conflicts + ops.mission.conflicts
    const errorOut = error && error.length > 500 ? `${error.slice(0, 500)}…` : error
    await db.idealSyncRun.update({
      where: { id: run.id },
      data: {
        status,
        finishedAt: new Date(),
        personsSeen: ops.personnel.seen,
        personsApplied: ops.personnel.applied,
        leavesSeen: ops.leave.seen,
        leavesApplied: ops.leave.applied,
        missionsSeen: ops.mission.seen,
        missionsApplied: ops.mission.applied,
        conflicts,
        error: errorOut,
        opsJson: JSON.stringify(ops),
      },
    })
    return {
      runId: run.id,
      status,
      personsSeen: ops.personnel.seen,
      personsApplied: ops.personnel.applied,
      leavesSeen: ops.leave.seen,
      leavesApplied: ops.leave.applied,
      missionsSeen: ops.mission.seen,
      missionsApplied: ops.mission.applied,
      conflicts,
      error: errorOut,
      ops,
    }
  }

  if (!settings.enabled) {
    return finish('FAILED', { personnel: emptyOp('SKIPPED'), leave: emptyOp('SKIPPED'), mission: emptyOp('SKIPPED') }, 'یکپارچه‌سازی ایده‌آل فعال نیست')
  }

  const personnel: IdealSyncOpResult = settings.personnelSync
    ? await runIndependent('پرسنل', (opOpts) => syncPersonnelOp(settings, actingUser, opOpts), opts)
    : emptyOp('SKIPPED')
  const leave: IdealSyncOpResult = settings.leaveSync
    ? await runIndependent('مرخصی', (opOpts) => syncSpanOp('LEAVE', settings, actingUser, opOpts), opts)
    : emptyOp('SKIPPED')
  const mission: IdealSyncOpResult = settings.missionSync
    ? await runIndependent('مأموریت', (opOpts) => syncSpanOp('MISSION', settings, actingUser, opOpts), opts)
    : emptyOp('SKIPPED')

  // honest overall status — a single unexecuted/unconfigured op keeps the run
  // out of SUCCESS; every enabled op failed → FAILED; nothing configured at
  // all → NOT_CONFIGURED; mixed outcomes → PARTIAL
  const results = [personnel, leave, mission]
  const enabled = results.filter((r) => r.status !== 'SKIPPED')
  const overall = (() => {
    if (!enabled.length) return 'SUCCESS' as const // nothing was asked — nothing faked
    if (enabled.every((r) => r.status === 'SUCCESS')) return 'SUCCESS' as const
    if (enabled.every((r) => r.status === 'NOT_CONFIGURED')) return 'NOT_CONFIGURED' as const
    if (enabled.every((r) => r.status === 'FAILED' || r.status === 'NOT_CONFIGURED')) return 'FAILED' as const
    return 'PARTIAL' as const
  })()
  const labelOf = (r: IdealSyncOpResult) =>
    r === personnel ? 'پرسنل' : r === leave ? 'مرخصی' : 'مأموریت'
  const error = enabled.some((r) => r.error || r.status === 'NOT_CONFIGURED' || r.status === 'FAILED')
    ? enabled
        .filter((r) => r.error || r.status === 'NOT_CONFIGURED')
        .map((r) => r.status === 'NOT_CONFIGURED' && !r.error
          ? `${labelOf(r)}: پیکربندی ناقص`
          : `${labelOf(r)}: ${r.error}`)
        .join('؛ ')
    : null
  if (overall === 'SUCCESS' || overall === 'PARTIAL') {
    // at least one op really ran against the source
    await db.idealSetting.update({ where: { id: 'ideal' }, data: { lastSyncAt: new Date() } }).catch(() => {})
  }
  return finish(overall, { personnel, leave, mission }, error)
}

/** Run one operation independently — its failure NEVER prevents the next.
 * Each op gets its OWN attempts counter (result.attempts = this op's real
 * transport attempts); when the caller passed a counter it accumulates the
 * run's total (for cross-op assertions). */
async function runIndependent(label: string, opFn: (opOpts: IdealTransportOptions) => Promise<IdealSyncOpResult>, opts: IdealTransportOptions): Promise<IdealSyncOpResult> {
  const perOp = { n: 0 }
  try {
    const result = await opFn({ ...opts, attempts: perOp })
    if (opts.attempts) opts.attempts.n += perOp.n
    return { ...result, attempts: perOp.n }
  } catch (e) {
    if (opts.attempts) opts.attempts.n += perOp.n
    const notConfigured = e instanceof IdealNotConfiguredError
    const message = e instanceof Error ? e.message : 'خطای ناشناخته'
    console.error(`[ideal] op «${label}» failed: ${message}`)
    return {
      ...emptyOp(notConfigured ? 'NOT_CONFIGURED' : 'FAILED'),
      attempts: perOp.n,
      error: notConfigured ? message : `ارتباط/اعتبارسنجی ناموفق: ${message}`,
    }
  }
}

/* ------------------------------------------------------------------ */
/* Local override bookkeeping                                          */
/* ------------------------------------------------------------------ */

/**
 * Record a LOCAL change that may contradict Ideal (called from personnel and
 * leave/mission edit paths). Keeps the local value, the ideal-side view (last
 * known), the mandatory reason and the acting user — nothing is silently
 * deleted. The NEXT sync flips the mapping/link to CONFLICT for the admin.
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
  // ONE open override per (entity, localId): a repeated local edit UPDATES the
  // open row (fresh value + reason) instead of piling up duplicates.
  const existing = await db.idealOverrideLog.findFirst({
    where: {
      personnelId: input.personnelId,
      entity: input.entity,
      localId: input.localId ?? null,
      resolvedAt: null,
    },
    orderBy: { createdAt: 'desc' },
  })
  const localValueJson = JSON.stringify(input.localValue)
  const idealValueJson = JSON.stringify(input.idealValue ?? { note: 'آخرین دادهٔ ایده‌آل در دسترس نیست' })
  if (existing) {
    if (existing.localValue !== localValueJson) {
      await db.idealOverrideLog.update({
        where: { id: existing.id },
        data: { localValue: localValueJson, idealValue: idealValueJson, reason: input.reason, changedBy: input.changedBy },
      })
    }
    return
  }
  await db.idealOverrideLog.create({
    data: {
      personnelId: input.personnelId,
      entity: input.entity,
      localId: input.localId ?? null,
      idealValue: idealValueJson,
      localValue: localValueJson,
      reason: input.reason,
      changedBy: input.changedBy,
    },
  })
}

/** Is this local LeaveRequest linked to an Ideal row? (used by the leave API
 *  to record an override BEFORE its local edit/delete — so the admin decision
 *  survives the next sync as a CONFLICT, never silently overwritten.) */
export async function idealLinkOfLeave(leaveRequestId: string): Promise<{ kind: 'LEAVE' | 'MISSION'; idealValueJson: string } | null> {
  const link = await db.idealLeaveLink.findFirst({ where: { leaveRequestId } })
  if (!link) return null
  return { kind: link.kind === 'MISSION' ? 'MISSION' : 'LEAVE', idealValueJson: link.idealValueJson }
}

/** ADMIN DECISION ACCEPT_IDEAL: re-apply the recorded Ideal payload of a link
 *  to its local row, immediately (the conflicts resolve route calls this AFTER
 *  closing the open overrides). Audited as its own action; the next sync then
 *  sees payload == canonical == local value and is a clean no-op. */
export async function reapplyIdealValueOfLink(linkId: string, actingUser: { id: string; username: string }): Promise<{ ok: boolean; recalc?: { personId: string; from: Date; to: Date } }> {
  const link = await db.idealLeaveLink.findUnique({ where: { id: linkId } })
  if (!link) return { ok: false }
  let plan: { externalId?: string; personId?: string; status?: string; start?: string; end?: string; reason?: string | null }
  try {
    plan = JSON.parse(link.idealValueJson)
  } catch {
    return { ok: false }
  }
  const start = plan.start ? new Date(plan.start) : null
  const end = plan.end ? new Date(plan.end) : null
  const status = plan.status as 'APPROVED' | 'PENDING' | 'REJECTED' | 'CANCELLED' | undefined
  if (!start || !end || !status || end < start) return { ok: false }
  const type = link.leaveRequestId
    ? (await db.leaveRequest.findUnique({ where: { id: link.leaveRequestId } }))?.leaveTypeId
    : (await db.leaveType.findFirst({ where: { isMission: link.kind === 'MISSION' } }))?.id
  if (!type) return { ok: false }
  const durationMinutes = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000))
  let target = link.leaveRequestId ? await db.leaveRequest.findUnique({ where: { id: link.leaveRequestId } }) : null
  if (!target) {
    target = await db.leaveRequest.create({
      data: {
        personId: link.personnelId,
        leaveTypeId: type,
        kind: durationMinutes < 1440 ? 'HOURLY' : 'DAILY',
        startDateTime: start,
        endDateTime: end,
        durationMinutes,
        reason: plan.reason ?? null,
        status,
        decisionNote: `ایده‌آل (${link.kind === 'MISSION' ? 'مأموریت' : 'مرخصی'}) — پذیرش مدیر`,
      },
    })
  } else {
    await db.leaveRequest.update({
      where: { id: target.id },
      data: {
        startDateTime: start,
        endDateTime: end,
        durationMinutes,
        status,
        reason: plan.reason ?? target.reason,
      },
    })
  }
  await db.idealLeaveLink.update({ where: { id: link.id }, data: { leaveRequestId: target.id, status: 'ACTIVE', lastIdealStatus: status, lastSeenAt: new Date() } })
  await auditSensitive({
    userId: actingUser.id,
    action: link.kind === 'MISSION' ? 'IDEAL_MISSION_APPLY' : 'IDEAL_LEAVE_APPLY',
    entity: 'LeaveRequest',
    entityId: target.id,
    new: { externalId: link.externalId, status, start: start.toISOString(), end: end.toISOString(), acceptedBy: actingUser.username },
    reason: 'پذیرش مقدار ایده‌آل توسط مدیر (حل تعارض)',
    source: 'IDEAL',
  })
  if (status === 'APPROVED') {
    return { ok: true, recalc: { personId: link.personnelId, from: addDaysMarker(dayMarkerOf(start), -1), to: addDaysMarker(dayMarkerOf(end), 1) } }
  }
  return { ok: true }
}
