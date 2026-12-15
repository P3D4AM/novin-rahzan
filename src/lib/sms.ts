/**
 * v1.9.3 (§9) — SMS notifications via ParsGreen (پارس گرین).
 * =====================================================================
 * API contract (from ParsGreen's official REST documentation — Postman
 * collection documenter.getpostman.com/view/5536918/TzRSh7rr, verified
 * 2026-12; nothing below is invented):
 *
 *   POST https://sms.parsgreen.ir/Apiv2/Message/SendSms
 *   Headers:
 *     Authorization: basic apikey:<API-KEY>
 *     Content-Type:  application/json
 *     Accept:        application/json
 *   Body:
 *     { "SmsBody": "متن پیامک",
 *       "Mobiles": ["09120000000", ...],     // multi-recipient supported
 *       "SmsNumber": "شماره فرستنده" }        // optional sender line
 *   Response:
 *     { "SuccessCount": 1,
 *       "DataList": [ { "SendStatus": 0, "Mobile": "09...", "ReqID": "..." } ],
 *       "R_Success": true, "R_Code": 0, "R_Error": null, "R_Message": "..." }
 *
 *   Delivery-status querying is NOT documented by the provider — the outbox
 *   records the provider ReqID and the send result only; no invented
 *   "delivery report" endpoint exists in this module.
 *
 * ARCHITECTURE (the task's reliability rules):
 *   * The punch pipeline only ENQUEUES (SmsOutbox rows) — a failing SMS
 *     service can never block or fail punch recording.
 *   * Structural dedupe: SmsOutbox unique(punchId, phone) — re-running a
 *     device sync, re-running the scheduler, or re-receiving the same punch
 *     can NEVER create a duplicate message.
 *   * A background dispatch tick (wired into src/lib/scheduler.ts) sends due
 *     messages with exponential backoff and a bounded retry count.
 *   * The API key is a server-side secret (Setting sms_api_key): it is never
 *     returned to the frontend (the settings API masks it) and never written
 *     to logs or error messages.
 */

import { db } from '@/lib/db'
import { formatJalaliMarker, formatTehranTime, dayMarkerOf } from '@/lib/time'
import { getAccess, resolveScope } from '@/lib/rbac'
import { decryptSecret, isEncryptedSecret } from '@/lib/secret-box'

export const PARSGREEN_SEND_URL = 'https://sms.parsgreen.ir/Apiv2/Message/SendSms'

/** Tests point the client at a local mock server with this env var (the same
 *  pattern as HOZOR_RT_URL in notify.ts) — production never sets it. */
function sendUrl(): string {
  return process.env.HOZOR_SMS_URL || PARSGREEN_SEND_URL
}

/* ------------------------------------------------------------------ */
/* Template rendering (§9.4) — PURE                                    */
/* ------------------------------------------------------------------ */

export interface SmsTemplateVars {
  firstName?: string
  lastName?: string
  time?: string
  date?: string
  direction?: string
  device?: string
  department?: string
}

/** Replace {{var}} placeholders. Unknown placeholders stay verbatim (the
 *  admin sees them and can fix the template) — never silently dropped. */
export function renderSmsTemplate(template: string, vars: SmsTemplateVars): string {
  if (!template) return ''
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, name: string) => {
    const v = (vars as Record<string, string | undefined>)[name]
    return v === undefined ? whole : v
  })
}

/* ------------------------------------------------------------------ */
/* ParsGreen client                                                    */
/* ------------------------------------------------------------------ */

export interface ParsgreenSendResult {
  ok: boolean
  /** provider ReqID per phone (present on success rows) */
  reqIds: Record<string, string>
  /** sanitized error (never contains the API key) */
  error: string | null
  /** provider message when available */
  message: string | null
}

/** Send one message to one or more recipients. PURE transport — no DB. */
export async function parsgreenSendSms(input: {
  apiKey: string
  sender?: string
  body: string
  phones: string[]
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<ParsgreenSendResult> {
  const { apiKey, sender, body, phones } = input
  const doFetch = input.fetchImpl ?? fetch
  if (!apiKey) return { ok: false, reqIds: {}, error: 'کلید API تنظیم نشده است', message: null }
  if (!phones.length) return { ok: false, reqIds: {}, error: 'شماره گیرنده‌ای ثبت نشده است', message: null }
  try {
    const res = await doFetch(sendUrl(), {
      method: 'POST',
      headers: {
        // exact header shape from the official docs: scheme "basic", literal
        // "apikey:" prefix + the key (NOT base64-encoded — per the docs).
        Authorization: `basic apikey:${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ SmsBody: body, Mobiles: phones, SmsNumber: sender ?? '' }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
    })
    const text = await res.text()
    let json: {
      SuccessCount?: number
      DataList?: Array<{ SendStatus?: number; Mobile?: string; ReqID?: string }>
      R_Success?: boolean
      R_Code?: number
      R_Error?: unknown
      R_Message?: string
    } | null = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (!res.ok || !json) {
      return {
        ok: false,
        reqIds: {},
        error: `پاسخ نامعتبر سرویس (HTTP ${res.status})`,
        message: typeof text === 'string' ? text.slice(0, 200) : null,
      }
    }
    if (json.R_Success === false) {
      const errText =
        typeof json.R_Error === 'string' && json.R_Error
          ? json.R_Error
          : json.R_Message
            ? json.R_Message
            : `کد خطای سرویس: ${json.R_Code ?? '?'}`
      return { ok: false, reqIds: {}, error: errText, message: json.R_Message ?? null }
    }
    const reqIds: Record<string, string> = {}
    for (const row of json.DataList ?? []) {
      if (row.Mobile && row.ReqID) reqIds[row.Mobile] = row.ReqID
    }
    return { ok: true, reqIds, error: null, message: json.R_Message ?? null }
  } catch (e) {
    // network/timeout errors — sanitized (no secret material in messages)
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, reqIds: {}, error: `خطای ارتباط با سرویس پیامک: ${msg}`.slice(0, 300), message: null }
  }
}

/* ------------------------------------------------------------------ */
/* Settings helpers                                                    */
/* ------------------------------------------------------------------ */

export const SMS_SETTING_DEFAULTS: Record<string, string> = {
  sms_provider: 'parsgreen',
  sms_enabled: 'false',
  sms_sender: '',
  sms_max_attempts: '5',
  sms_template_in:
    'کارمند: {{firstName}} {{lastName}}\nورود: {{time}}\nتاریخ: {{date}}\nدستگاه: {{device}}',
  sms_template_out:
    'کارمند: {{firstName}} {{lastName}}\nخروج: {{time}}\nتاریخ: {{date}}\nدستگاه: {{device}}',
}

async function readSettings(keys: string[]): Promise<Record<string, string>> {
  const rows = await db.setting.findMany({ where: { id: { in: keys } } })
  const out: Record<string, string> = {}
  for (const k of keys) out[k] = SMS_SETTING_DEFAULTS[k] ?? ''
  for (const r of rows) {
    // v1.10.0 (§6): the API key is encrypted at rest — decrypt on read; every
    // other setting stays a plain string exactly as before.
    out[r.id] = r.id === 'sms_api_key' ? readSmsApiKey(r.value) : r.value
  }
  // v1.10.1 (final-audit §5-item2): an EMPTY stored template falls back to the
  // real Persian default — a fresh install (or a legacy cleared row) must
  // never render blank SMS. The PUT validation makes new empty rows
  // impossible; this covers the rows that already exist.
  for (const k of ['sms_template_in', 'sms_template_out'] as const) {
    if (!String(out[k] ?? '').trim()) out[k] = SMS_SETTING_DEFAULTS[k]
  }
  return out
}

/** Parse the bounded retry count (default 5, range 1..10). */
export function parseSmsMaxAttempts(v: string | undefined): number {
  const n = Number(v)
  if (!Number.isFinite(n) || !Number.isInteger(n)) return 5
  return Math.min(10, Math.max(1, n))
}

/** v1.10.0 (§6): read the API key AT-REST-SAFE — the Setting value is
 *  AES-256-GCM encrypted (enc:v1:) since v1.10.0; legacy plaintext passes
 *  through unchanged (read-compat). Returns '' when the key is missing or
 *  unreadable (lost key file) — the caller reports honestly, never guesses. */
export function readSmsApiKey(stored: string | undefined | null): string {
  if (!stored) return ''
  if (isEncryptedSecret(stored)) {
    // decryptSecret returns null on a lost/corrupt key file — say "not set"
    // so the admin is asked to re-enter it (the stored ciphertext is kept).
    return decryptSecret(stored) ?? ''
  }
  return stored
}

/** Exponential backoff schedule (seconds) for attempt n (1-based). */
export function smsBackoffSeconds(attempt: number): number {
  const table = [60, 300, 900, 3600, 14400] // 1m, 5m, 15m, 1h, 4h
  const i = Math.min(Math.max(1, attempt) - 1, table.length - 1)
  return table[i]
}

/* ------------------------------------------------------------------ */
/* Enqueue (the ONLY thing the punch pipeline calls — never throws)     */
/* ------------------------------------------------------------------ */

/**
 * Catch-up enqueue for a person's recent punches: every punch with a KNOWN
 * effective direction (IN/OUT) that has no outbox row yet gets one per
 * subscribed phone. v1.10.0 (§6): recipients are SYSTEM USERS (SmsRecipient —
 * watchMode SELF|ALL|DEPARTMENTS|PERSONS, multi-phone); legacy v1.9.3
 * subscriptions were imported by migrate-v1.10.0.mjs as legacy recipient rows,
 * so nobody silently stops receiving. Idempotent by construction
 * (unique punchId+phone), so re-running a device sync, the scheduler, or this
 * function itself can never duplicate messages. NEVER throws — SMS problems
 * must not disturb the punch/recalc pipeline (errors are logged and swallowed).
 */
export async function enqueuePunchSmsCatchUp(input: {
  personId: string
  since: Date
}): Promise<{ enqueued: number; skippedUnknown: number; skippedBlank: number; skippedOutOfScope: number }> {
  const out = { enqueued: 0, skippedUnknown: 0, skippedBlank: 0, skippedOutOfScope: 0 }
  try {
    const settings = await readSettings(Object.keys(SMS_SETTING_DEFAULTS).concat(['sms_api_key']))
    if (settings.sms_enabled !== 'true') return out

    const [person, recipients] = await Promise.all([
      db.personnel.findUnique({
        where: { id: input.personId },
        select: { id: true, departmentId: true, firstName: true, lastName: true },
      }),
      db.smsRecipient.findMany({
        where: { enabled: true },
        include: { user: { select: { id: true, username: true, fullName: true, role: true, personnelId: true } } },
      }),
    ])
    if (!person) return out
    // recipients whose WATCH set covers this person (interlocked with their
    // RBAC scope at write time; ALL was collapsed to PERSONS for scoped users)
    const watchMatches = recipients.filter((r) => {
      const watch = JSON.parse(r.watchJson || '[]') as string[]
      switch (r.watchMode) {
        case 'SELF':
          return !!r.user?.personnelId && r.user.personnelId === person.id
        case 'ALL':
          return true
        case 'DEPARTMENTS':
          return !!person.departmentId && watch.includes(person.departmentId)
        case 'PERSONS':
          return watch.includes(person.id)
        default:
          return false
      }
    })
    // v1.10.1 (final-audit §5-item10): RE-INTERLOCK AT ENQUEUE — the watch set
    // is checked against the recipient user's CURRENT org scope on every pass.
    // A manager whose role/scope shrank AFTER the row was saved stops receiving
    // out-of-scope SMS immediately (the write-time interlock alone went stale).
    // Legacy rows without a user link keep their saved behavior (documented).
    const watching: typeof watchMatches = []
    for (const r of watchMatches) {
      if (!r.user) {
        watching.push(r)
        continue
      }
      try {
        const ctx = await getAccess({
          id: r.user.id, username: r.user.username, role: r.user.role as 'SUPER_ADMIN' | 'ADMIN' | 'APPROVER' | 'EMPLOYEE',
          fullName: r.user.fullName, personId: r.user.personnelId,
        })
        if (ctx.scopeType === 'ALL') {
          watching.push(r)
          continue
        }
        const scope = await resolveScope(ctx)
        if (scope.ids.has(person.id)) watching.push(r)
        else out.skippedOutOfScope++
      } catch {
        // a broken recipient row never widens delivery — skip it loudly
        out.skippedOutOfScope++
      }
    }
    if (!watching.length) return out

    const punches = await db.punchRecord.findMany({
      where: { personId: input.personId, timestamp: { gte: input.since } },
      select: {
        id: true,
        timestamp: true,
        effectiveDirection: true,
        deviceId: true,
        person: { select: { firstName: true, lastName: true, department: { select: { name: true } } } },
      },
      orderBy: { timestamp: 'asc' },
    })
    // PunchRecord has no device relation — resolve device names in one query.
    const deviceIds = [...new Set(punches.map((p) => p.deviceId).filter((x): x is string => !!x))]
    const deviceNames = new Map<string, string>()
    if (deviceIds.length) {
      const devs = await db.device.findMany({ where: { id: { in: deviceIds } }, select: { id: true, name: true } })
      for (const d of devs) deviceNames.set(d.id, d.name)
    }
    for (const pu of punches) {
      const dir = pu.effectiveDirection === 'IN' || pu.effectiveDirection === 'OUT' ? pu.effectiveDirection : null
      if (!dir) {
        out.skippedUnknown++ // never guess a direction in an SMS (§1.3/§9)
        continue
      }
      const targets = watching.filter((s) => (dir === 'IN' ? s.onIn : s.onOut))
      if (!targets.length) continue
      const template = dir === 'IN' ? settings.sms_template_in : settings.sms_template_out
      const body = renderSmsTemplate(template, {
        firstName: pu.person?.firstName ?? '',
        lastName: pu.person?.lastName ?? '',
        time: formatTehranTime(pu.timestamp),
        date: formatJalaliMarker(dayMarkerOf(pu.timestamp), { fa: true }),
        direction: dir === 'IN' ? 'ورود' : 'خروج',
        device: (pu.deviceId ? deviceNames.get(pu.deviceId) : undefined) ?? '—',
        department: pu.person?.department?.name ?? '—',
      })
      // v1.10.1 (final-audit §5-item2): a rendered EMPTY body is never queued —
      // a blank SMS is never what anyone subscribed to.
      if (!body.trim()) {
        out.skippedBlank++
        continue
      }
      // v1.10.0 (§6): MULTI-PHONE recipients — every phone of every watching
      // recipient gets at most ONE message per punch (unique(punchId, phone)).
      const phones: string[] = []
      for (const sub of targets) {
        for (const ph of JSON.parse(sub.phonesJson || '[]') as string[]) {
          if (!phones.includes(ph)) phones.push(ph)
        }
      }
      for (const phone of phones) {
        // pre-check avoids the noisy P2002 error log in the common (re-run)
        // path; the DB unique(punchId, phone) stays as the final safeguard.
        const already = await db.smsOutbox.findFirst({ where: { punchId: pu.id, phone }, select: { id: true } })
        if (already) continue
        try {
          await db.smsOutbox.create({
            data: {
              punchId: pu.id,
              personId: input.personId,
              direction: dir,
              phone,
              body,
              maxAttempts: parseSmsMaxAttempts(settings.sms_max_attempts),
            },
          })
          out.enqueued++
        } catch {
          // unique(punchId, phone) violation → already enqueued: dedupe worked
        }
      }
    }
  } catch (e) {
    console.error('[sms] enqueue failed (pipeline unaffected):', e instanceof Error ? e.message : e)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Dispatch tick (called by the scheduler; also manually testable)      */
/* ------------------------------------------------------------------ */

export interface SmsDispatchSummary {
  due: number
  sent: number
  failed: number
  scheduledRetry: number
  exhausted: number
}

/** One dispatch pass: send every DUE message (PENDING, nextAttemptAt ≤ now,
 *  attempts < maxAttempts). Failures back off exponentially; exhausted
 *  retries are marked FAILED. Never throws. */
export async function dispatchSmsOutbox(now: Date = new Date()): Promise<SmsDispatchSummary> {
  const summary: SmsDispatchSummary = { due: 0, sent: 0, failed: 0, scheduledRetry: 0, exhausted: 0 }
  try {
    const settings = await readSettings(['sms_api_key', 'sms_sender', 'sms_enabled'])
    if (settings.sms_enabled !== 'true') return summary
    const due = await db.smsOutbox.findMany({
      where: {
        status: 'PENDING',
        nextAttemptAt: { lte: now },
        attempts: { lt: 15 }, // hard upper bound; per-row maxAttempts governs
      },
      orderBy: { nextAttemptAt: 'asc' },
      take: 20, // bounded per tick — one bad phone can never stall the queue
    })
    summary.due = due.length
    for (const m of due) {
      if (m.attempts >= m.maxAttempts) {
        await db.smsOutbox.update({ where: { id: m.id }, data: { status: 'FAILED', error: 'تعداد تلاش‌ها به حداکثر رسید', lastAttemptAt: now } })
        summary.exhausted++
        continue
      }
      const result = await parsgreenSendSms({
        apiKey: settings.sms_api_key,
        sender: settings.sms_sender || undefined,
        body: m.body,
        phones: [m.phone],
      })
      if (result.ok) {
        await db.smsOutbox.update({
          where: { id: m.id },
          data: {
            status: 'SENT',
            attempts: m.attempts + 1,
            lastAttemptAt: now,
            sentAt: now,
            providerMessageId: result.reqIds[m.phone] ?? null,
            error: null,
          },
        })
        summary.sent++
      } else {
        const attempts = m.attempts + 1
        if (attempts >= m.maxAttempts) {
          await db.smsOutbox.update({
            where: { id: m.id },
            data: { status: 'FAILED', attempts, lastAttemptAt: now, error: result.error },
          })
          summary.exhausted++
        } else {
          const next = new Date(now.getTime() + smsBackoffSeconds(attempts) * 1000)
          await db.smsOutbox.update({
            where: { id: m.id },
            data: { attempts, lastAttemptAt: now, nextAttemptAt: next, error: result.error },
          })
          summary.scheduledRetry++
        }
        summary.failed++
      }
    }
  } catch (e) {
    console.error('[sms] dispatch tick failed:', e instanceof Error ? e.message : e)
  }
  return summary
}
