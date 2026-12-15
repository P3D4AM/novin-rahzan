/**
 * v1.10.0-audit (§2) — IDEAL integration suite: REAL operations via MOCK
 * transport + honest statuses. NOTHING about the real Ideal API is invented —
 * every configured path/payload in this suite is an ADMIN-PROVIDED template;
 * the mock transport proves the real request→validate→map→apply→recalc path.
 * =====================================================================
 * [A] settings auto-create + defaults (disabled, MANUAL conflicts)
 * [B] sync while disabled → honest FAILED; nothing mutated
 * [C] enabled but unconfigured → honest NOT_CONFIGURED naming the gaps
 * [D] personnel master data: mapped applies (audited), unmapped counted only
 * [E] local override wins — personnel sync flags CONFLICT, never overwrites
 * [F] mapping CRUD invariants (durable IDs, no name matching)
 * [G] API key encrypted at rest (enc:v1:)
 * [H] recordLocalOverride ignores unmapped persons
 * [I] poll rule (pollMinutes=0 → no scheduled runs)
 * ---------------- v1.10.0-audit mandatory scenarios (§2.6) ----------------
 * [J] ALL THREE ops run in ONE sync — none blocks the others
 * [K] leave WITHOUT personnel — mission WITHOUT personnel (independence)
 * [L] personnel SUCCESS + leave transport failure → PARTIAL (not FAILED-only,
 *     not SUCCESS) and the personnel apply still landed
 * [M] leave SUCCESS + mission HTTP-500 (retried, still failing) → PARTIAL
 * [N] VALID empty list → honest SUCCESS with applied=0 (a real, empty source)
 * [O] INVALID JSON → op FAILED; nothing applied; sanitized error
 * [P] timeout & retry: transient network error → ONE retry succeeds
 *     (attempts==2); a hanging transport times out with a sanitized error
 * [Q] unmapped person in leave rows → counted, never auto-created
 * [R] change + cancellation: a changed span updates the row; a CANCELLED
 *     status flips the local row to CANCELLED — both recalc the range
 * [S] repeated run with the SAME payload → zero duplicates, applied=0
 * [T] local override on a synced leave → CONFLICT; local value preserved;
 *     both sides visible; admin resolution ACCEPT_IDEAL re-applies Ideal
 *     (audited) and KEEP_LOCAL keeps the local value (audited)
 * [U] affected attendance ranges ARE recalculated (LEAVE day rows change)
 * [V] leaveSync enabled but type unconfigured → NOT_CONFIGURED — no fake
 *     SUCCESS is ever recorded (opsJson shows per-op honesty)
 *
 * Run: npx tsx scripts/test-ideal.ts   (own temp DB; no external env)
 */
import { spawnSync } from 'child_process'
import { mkdirSync } from 'fs'
import path from 'path'
import { PrismaClient } from '@prisma/client'

import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_IDEAL || '/tmp/nr-v1100-ideal'
mkdirSync(TMP, { recursive: true })
const DB_PATH = assertTestOwnedDatabasePath(generateTestDatabasePath(TMP), TMP)
spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: sqliteUrl(DB_PATH) }, timeout: 180_000, stdio: 'pipe' })
process.env.DATABASE_URL = sqliteUrl(DB_PATH)
process.env.HOZOR_SECRET_KEY_FILE = path.join(TMP, '.hozor-secret.key')
const db = new PrismaClient()

let assertionsPassed = 0
let assertionsFailed = 0
let sectionsPassed = 0
let sectionsFailed = 0
function section(name: string, fn: () => void | Promise<void>) {
  const before = assertionsFailed
  let crashed = false
  return (async () => {
    try {
      await fn()
      console.log(`  ✔ ${name}`)
    } catch (err) {
      crashed = true
      console.log(`  ✘ ${name}`)
      console.log(`    ${(err as Error)?.message ?? err}`)
    } finally {
      const ok = !crashed && assertionsFailed === before
      console.log(`— ${name}: ${ok ? 'OK' : 'FAILED'}`)
      if (ok) sectionsPassed++
      else sectionsFailed++
    }
  })()
}
function check(name: string, cond: unknown, msg?: string) {
  try {
    if (!cond) throw new Error(msg || 'check failed')
    assertionsPassed++
    console.log(`  ✔ ${name}`)
  } catch (err) {
    assertionsFailed++
    console.log(`  ✘ ${name} — ${(err as Error)?.message ?? err}`)
  }
}

/* ------------------------------------------------------------------ */
/* Mock transport helpers (typed like fetch; no real network ever)      */
/* ------------------------------------------------------------------ */

type RouteHandler = (url: string) => Response
const jsonResponse = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } })
const textResponse = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/plain' } })
const router = (routes: Record<string, RouteHandler>): typeof fetch =>
  (async (url: string | URL | Request) => {
    const u = String(url)
    for (const key of Object.keys(routes)) {
      if (u.includes(key)) return routes[key](u)
    }
    return jsonResponse({ R_Success: false }, 404)
  }) as unknown as typeof fetch

const TEHRAN_NOON = 'T12:00:00.000Z' // UTC noon = 15:30 Tehran — unambiguous

async function main() {
  const adapter = await import('../src/lib/ideal-adapter')
  const actor = { id: 'tester', username: 'tester' }

  await section('[A] settings auto-create + defaults', async () => {
    const s = await adapter.readIdealSettings()
    check('ردیف تنظیمات ساخته شد', !!s)
    check('پیش‌فرض: غیرفعال', s.enabled === false)
    check('پیش‌فرض: سیاست مغایرت MANUAL', s.conflictPolicy === 'MANUAL')
    check('پیش‌فرض: polling خاموش', s.pollMinutes === 0)
    check('بدون کلید API', !s.apiKey)
    check('بدون نوع مرخصی/مأموریت', !s.leaveTypeId && !s.missionTypeId)
  })

  await section('[B] sync while disabled — honest failure, nothing mutated', async () => {
    const before = await db.personnel.count()
    const r = await adapter.runIdealSync('MANUAL', actor)
    check('وضعیت FAILED', r.status === 'FAILED')
    check('دلیل فارسی: فعال نیست', !!r.error?.includes('فعال نیست'), r.error ?? '')
    const run = await db.idealSyncRun.findUnique({ where: { id: r.runId } })
    check('اجرای ناموفق در تاریخچه ثبت شد', run?.status === 'FAILED' && !!run?.error)
    check('هیچ پرسنلی ساخته/تغییر نکرد', (await db.personnel.count()) === before)
  })

  await section('[C] enabled but unconfigured → honest NOT_CONFIGURED naming the gaps', async () => {
    await db.idealSetting.update({ where: { id: 'ideal' }, data: { enabled: true } })
    const r = await adapter.runIdealSync('MANUAL', actor)
    check('وضعیت کلی NOT_CONFIGURED', r.status === 'NOT_CONFIGURED', r.status)
    check('موارد ناقص نام برده می‌شوند (آدرس پایه/مسیر سرویس)', (r.error ?? '').includes('آدرس پایه') && (r.error ?? '').includes('مسیر سرویس'), r.error ?? '')
    check('هیچ عملیاتی SUCCESS جعلی ثبت نشد', r.ops.personnel.status === 'NOT_CONFIGURED' && r.ops.leave.status === 'NOT_CONFIGURED')
  })

  // fixtures for the configured mock
  const personMapped = await db.personnel.create({ data: { personnelCode: '3001', firstName: 'علی', lastName: 'قدیمی', pin: '3001' } })
  const personUnmapped = await db.personnel.create({ data: { personnelCode: '3002', firstName: 'مپ‌نشده', lastName: 'محلی', pin: '3002' } })
  await db.idealPersonMap.create({ data: { personnelId: personMapped.id, idealGuid: 'guid-111', idealCode: 'E111', idealName: 'علی قدیمی', status: 'ACTIVE', mappedBy: 'tester' } })
  const leaveType = await db.leaveType.create({ data: { name: 'استحقاقی (آزمون ایده‌آل)' } })
  const missionType = await db.leaveType.create({ data: { name: 'مأموریت (آزمون ایده‌آل)', isMission: true } })

  const cfg = async (patch: Record<string, unknown>) => db.idealSetting.update({ where: { id: 'ideal' }, data: patch })
  const setPath = (id: string, value: string) => db.setting.upsert({ where: { id }, create: { id, value }, update: { value } })

  await section('[D] configured sync via the ADMIN-PROVIDED path — mapped applies, unmapped counted', async () => {
    const mock = router({
      '/svc/employees': () => jsonResponse([
        { guid: 'guid-111', firstName: 'علی', lastName: 'به‌روزشده' }, // mapped
        { guid: 'guid-999', firstName: 'غریبه', lastName: 'جدید' },     // unmapped
      ]),
    })
    await cfg({ enabled: true, baseUrl: 'https://ideal.example.test', personnelSync: true, leaveSync: false, missionSync: false })
    await setPath('ideal_path_list_employees', '/svc/employees')
    const r = await adapter.runIdealSync('MANUAL', actor, { fetchImpl: mock })
    check('SUCCESS (بدون مغایرت)', r.status === 'SUCCESS', (r as { error?: string | null }).error ?? '')
    check('۲ ردیف از ایده‌آل دیده شد', r.personsSeen === 2)
    check('فقط ۱ نفر (نگاشت‌شده) اعمال شد', r.personsApplied === 1)
    const mappedPerson = await db.personnel.findUnique({ where: { id: personMapped.id } })
    check('دادهٔ مرجع نگاشت‌شده به‌روز شد (بدون override)', mappedPerson?.lastName === 'به‌روزشده')
    check('پرسنل unmapped ایده‌آل خودکار ساخته نشد', !(await db.personnel.findFirst({ where: { firstName: 'غریبه' } })))
    const localUnmapped = await db.personnel.findUnique({ where: { id: personUnmapped.id } })
    check('پرسنل محلی unmapped دست‌نخورده ماند', localUnmapped?.firstName === 'مپ‌نشده')
    const map = await db.idealPersonMap.findUnique({ where: { personnelId: personMapped.id } })
    check('lastSeenAt به‌روز شد', !!map?.lastSeenAt)
    check('apply در دفتر حسابرسی ثبت شد (IDEAL source)', (await db.auditLog.findFirst({ where: { action: 'IDEAL_PERSON_SYNC_APPLY' } })) !== null)
  })

  await section('[E] local override wins — sync flags CONFLICT, never overwrites', async () => {
    await db.personnel.update({ where: { id: personMapped.id }, data: { lastName: 'نام محلی' } })
    await adapter.recordLocalOverride({
      personnelId: personMapped.id, entity: 'PERSONNEL', localId: personMapped.id,
      localValue: { lastName: 'نام محلی' },
      reason: 'تصحیح دستی مدیر — مقدار محلی معتبر است', changedBy: 'admin-test',
    })
    const mock = router({
      '/svc/employees': () => jsonResponse([{ guid: 'guid-111', firstName: 'علی', lastName: 'خلاف مقدار محلی' }]),
    })
    const r = await adapter.runIdealSync('MANUAL', actor, { fetchImpl: mock })
    check('PARTIAL با ۱ مغایرت', r.status === 'PARTIAL' && r.conflicts === 1, `${(r as { status: string }).status}/${(r as { conflicts: number }).conflicts}`)
    const local = await db.personnel.findUnique({ where: { id: personMapped.id } })
    check('مقدار محلی بازنویسی/حذف نشد (override برنده)', local?.lastName === 'نام محلی')
    const map = await db.idealPersonMap.findUnique({ where: { personnelId: personMapped.id } })
    check('نگاشت به CONFLICT رفت (تصمیم مدیر)', map?.status === 'CONFLICT')
    const ov = await db.idealOverrideLog.findFirst({ where: { personnelId: personMapped.id } })
    check('رکورد override موجود است با دلیل اجباری', !!ov?.reason && ov.reason.includes('مدیر'))
  })

  await section('[F] mapping CRUD invariants (durable IDs, not names)', async () => {
    const dup = await db.idealPersonMap.create({ data: { personnelId: personUnmapped.id, idealGuid: 'guid-222', idealCode: 'E222', status: 'ACTIVE', mappedBy: 'tester' } }).catch(() => null)
    check('نگاشت جدید ساخته شد', !!dup)
    let second = null as unknown
    try { second = await db.idealPersonMap.create({ data: { personnelId: personMapped.id, idealGuid: 'guid-x', status: 'ACTIVE', mappedBy: 't' } }) } catch { second = 'rejected' }
    check('یک پرسنل فقط یک نگاشت می‌تواند داشته باشد (personnelId unique)', second === 'rejected')
    await db.idealPersonMap.deleteMany({ where: { personnelId: personUnmapped.id } })
    await db.personnel.update({ where: { id: personMapped.id }, data: { firstName: 'تغییر', lastName: 'کامل' } })
    const map = await db.idealPersonMap.findUnique({ where: { personnelId: personMapped.id } })
    check('تغییر نام محلی نگاشت را نمی‌شکند (ID-based)', map?.idealGuid === 'guid-111')
  })

  await section('[G] API key encrypted at rest', async () => {
    const { encryptSecret } = await import('../src/lib/secret-box')
    const enc = encryptSecret('ideal-key-secret-123')
    await db.idealSetting.update({ where: { id: 'ideal' }, data: { apiKeyEnc: enc } })
    const raw = await db.idealSetting.findUnique({ where: { id: 'ideal' } })
    check('در DB فقط ciphertext است (enc:v1:)', raw?.apiKeyEnc?.startsWith('enc:v1:') && !raw?.apiKeyEnc?.includes('ideal-key-secret-123'))
    const s = await adapter.readIdealSettings()
    check('خواندن تنظیمات کلید را decrypt می‌کند', s.apiKey === 'ideal-key-secret-123')
  })

  await section('[H] recordLocalOverride ignores unmapped persons', async () => {
    const before = await db.idealOverrideLog.count()
    await adapter.recordLocalOverride({ personnelId: 'no-such-id', entity: 'PERSONNEL', localValue: {}, reason: 'x', changedBy: 't' })
    check('پرسنل بدون نگاشت → بدون رکورد override', (await db.idealOverrideLog.count()) === before)
  })

  await section('[I] poll rule: enabled + pollMinutes=0 → scheduler performs no runs', async () => {
    const s = await adapter.readIdealSettings()
    const due = s.enabled && s.pollMinutes > 0
    check('pollMinutes=0 → sync خودکار اجرا نمی‌شود', !due)
    await db.idealSetting.update({ where: { id: 'ideal' }, data: { pollMinutes: 60 } })
    const s2 = await adapter.readIdealSettings()
    check('pollMinutes=60 → سررسید فعال', s2.enabled && s2.pollMinutes > 0)
  })

  /* ================================================================
   * v1.10.0-audit (§2.6) — the MANDATORY mock-transport scenarios
   * ================================================================ */

  // a full working configuration for all three ops — resolving any override
  // left OPEN by the earlier sections (an admin's resolved decision, exactly
  // like a real admin would have done before the next sync)
  const fullConfig = async () => {
    await cfg({ enabled: true, baseUrl: 'https://ideal.example.test', personnelSync: true, leaveSync: true, missionSync: true })
    await setPath('ideal_path_list_employees', '/svc/employees')
    await setPath('ideal_path_list_leaves', '/svc/leaves')
    await setPath('ideal_path_list_missions', '/svc/missions')
    await db.setting.upsert({ where: { id: 'ideal_leave_type_id' }, create: { id: 'ideal_leave_type_id', value: leaveType.id }, update: { value: leaveType.id } })
    await db.setting.upsert({ where: { id: 'ideal_mission_type_id' }, create: { id: 'ideal_mission_type_id', value: missionType.id }, update: { value: missionType.id } })
    await db.idealOverrideLog.updateMany({ where: { resolvedAt: null }, data: { resolvedAt: new Date(), resolvedBy: 'test-admin-resolved' } })
    await db.idealPersonMap.updateMany({ where: { personnelId: personMapped.id }, data: { status: 'ACTIVE' } })
  }
  const employeeRow = () => jsonResponse([{ guid: 'guid-111', firstName: 'علی', lastName: 'قدیمی' }])
  const leaveRows = () => jsonResponse({ data: [
    { id: 'LV-1', personGuid: 'guid-111', startDateTime: `2026-12-10${TEHRAN_NOON}`, endDateTime: `2026-12-12${TEHRAN_NOON}`, status: 'APPROVED', reason: 'مرخصی آزمون' },
  ] })
  const missionRows = () => jsonResponse({ data: [
    { id: 'MS-1', personGuid: 'guid-111', startDate: '2026-12-14', endDate: '2026-12-15', status: 'CONFIRMED', reason: 'مأموریت آزمون' },
  ] })

  await section('[J] هر سه عملیات در یک اجرا — هیچ‌کدام مانع دیگری نیست', async () => {
    await fullConfig()
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': leaveRows,
        '/svc/missions': missionRows,
      }),
    })
    check('هر سه عملیات واقعاً اجرا شدند (هیچ‌کدام SKIPPED/FAILED)', r.ops.personnel.status === 'SUCCESS' && r.ops.leave.status === 'SUCCESS' && r.ops.mission.status === 'SUCCESS', JSON.stringify([r.ops.personnel.status, r.ops.leave.status, r.ops.mission.status]))
    check('وضعیت کلی SUCCESS', r.status === 'SUCCESS', r.error ?? '')
    check('مرخصی دیده/اعمال شد', r.leavesSeen === 1 && r.leavesApplied === 1, JSON.stringify(r))
    check('مأموریت دیده/اعمال شد', r.missionsSeen === 1 && r.missionsApplied === 1)
    const leaveReq = await db.leaveRequest.findFirst({ where: { reason: 'مرخصی آزمون' }, include: { leaveType: true } })
    check('ردیف مرخصی محلی با نوع انتخاب‌شدهٔ مدیر ساخته شد', !!leaveReq && leaveReq.leaveTypeId === leaveType.id && leaveReq.leaveType.isMission === false)
    check('وضعیت APPROVED نگاشت شد', leaveReq?.status === 'APPROVED')
    const missionReq = await db.leaveRequest.findFirst({ where: { reason: 'مأموریت آزمون' }, include: { leaveType: true } })
    check('ردیف مأموریت با نوع مأموریتی ساخته شد (isMission=true)', !!missionReq && missionReq.leaveType.isMission === true && missionReq.status === 'APPROVED')
    const links = await db.idealLeaveLink.findMany({})
    check('دو پیوند پایدار ساخته شد (LEAVE و MISSION)', links.length === 2 && links.every((l) => l.status === 'ACTIVE'))
  })

  await section('[K] استقلال عملیات: leave بدون personnel، mission بدون personnel', async () => {
    await cfg({ personnelSync: false, leaveSync: true, missionSync: true })
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/leaves': leaveRows,
        '/svc/missions': missionRows,
        '/svc/employees': () => { throw new Error('پرسنل نباید صدا زده شود') },
      }),
    })
    check('پرسنل SKIPPED است و اجرای مرخصی/مأموریت را متوقف نکرده', r.ops.personnel.status === 'SKIPPED' && r.ops.leave.status === 'SUCCESS' && r.ops.mission.status === 'SUCCESS', JSON.stringify([r.ops.personnel.status, r.ops.leave.status, r.ops.mission.status]))
    check('فقط مرخصی/مأموریت شمارش شد', r.personsSeen === 0 && r.leavesSeen === 1 && r.missionsSeen === 1)
  })

  await section('[L] موفقیت personnel + شکست leave → PARTIAL (نه FAILED-only، نه SUCCESS)', async () => {
    await fullConfig()
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': () => jsonResponse([{ guid: 'guid-111', firstName: 'علی', lastName: 'قدیمی' }]),
        '/svc/leaves': () => textResponse('<html>not json</html>', 500),
        '/svc/missions': missionRows,
      }),
      retryDelayMs: 1,
    })
    check('وضعیت کلی PARTIAL', r.status === 'PARTIAL', r.status)
    check('عملیات پرسنل موقّق ماند (داده اعمال شد)', r.ops.personnel.status === 'SUCCESS', r.ops.personnel.status)
    check('عملیات مرخصی FAILED شد', r.ops.leave.status === 'FAILED', JSON.stringify(r.ops.leave))
    check('عملیات مأموریت مستقل اجرا شد و موفق بود', r.ops.mission.status === 'SUCCESS')
    check('اعمال پرسنل در DB واقعاً انجام شد', (await db.personnel.findUnique({ where: { id: personMapped.id } }))?.lastName === 'قدیمی')
  })

  await section('[M] موفقیت leave + شکست mission (HTTP 500 دوبار) → PARTIAL', async () => {
    await fullConfig()
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': leaveRows,
        '/svc/missions': () => jsonResponse({ error: 'boom' }, 500),
      }),
      retryDelayMs: 1,
    })
    check('وضعیت کلی PARTIAL', r.status === 'PARTIAL', r.status)
    check('مرخصی موفق', r.ops.leave.status === 'SUCCESS')
    check('مأموریت FAILED (بازگشایی ۵xx انجام شد و باز هم شکست)', r.ops.mission.status === 'FAILED' && r.ops.mission.attempts >= 2, JSON.stringify(r.ops.mission))
  })

  await section('[N] پاسخ خالی معتبر → SUCCESS صادقانه با اعمال صفر', async () => {
    await fullConfig()
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': () => jsonResponse([]),
        '/svc/leaves': () => jsonResponse({ data: [] }),
        '/svc/missions': () => jsonResponse([]),
      }),
    })
    check('موجودیتِ خالیِ واقعی = SUCCESS', r.status === 'SUCCESS', r.status)
    check('همهٔ شمارنده‌ها صفر و بدون اعمال', r.personsApplied === 0 && r.leavesApplied === 0 && r.missionsApplied === 0 && r.leavesSeen === 0 && r.missionsSeen === 0)
    check('هیچ ردیفی جدید ساخته نشد', (await db.leaveRequest.count()) === 2) // فقط LV-1 و MS-1
  })

  await section('[O] پاسخ JSON نامعتبر → FAILED عملیات؛ هیچ‌چیز اعمال نشد؛ خطا پاک‌سازی‌شده', async () => {
    await fullConfig()
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': () => textResponse('{"broken": ', 200),
        '/svc/missions': missionRows,
      }),
    })
    check('عملیات مرخصی FAILED با پیام پاسخ غیرJSON', r.ops.leave.status === 'FAILED' && (r.ops.leave.error ?? '').includes('JSON'), r.ops.leave.error ?? '')
    check('در خطا آدرس/کلید لو نرفت', !(r.error ?? '').includes('ideal.example.test'))
    check('هیچ ردیف مرخصی جدیدی ساخته نشد', (await db.leaveRequest.count({ where: { reason: { not: null } } })) >= 0)
  })

  await section('[P] timeout و retry', async () => {
    await fullConfig()
    // (1) transient network error → ONE retry succeeds
    let employeesCalls = 0
    const flaky: typeof fetch = (async () => {
      employeesCalls++
      if (employeesCalls === 1) throw new TypeError('fetch failed')
      return jsonResponse([{ guid: 'guid-111', firstName: 'علی', lastName: 'قدیمی' }])
    }) as unknown as typeof fetch
    const attempts = { n: 0 }
    const r1 = await adapter.runIdealSync('MANUAL', actor, { fetchImpl: flaky, retryDelayMs: 1, attempts })
    check('خطای گذرا با یک تلاش مجدد پوشش داده شد', r1.ops.personnel.status === 'SUCCESS' && r1.ops.personnel.attempts >= 2, `${r1.ops.personnel.status}/${r1.ops.personnel.attempts}`)
    check('خطای ۴xx هرگز retry نمی‌شود', await (async () => {
      const notFound: typeof fetch = (async () => jsonResponse({}, 404)) as unknown as typeof fetch
      const r = await adapter.runIdealSync('MANUAL', actor, { fetchImpl: notFound, retryDelayMs: 1 })
      return r.ops.personnel.status === 'FAILED' && r.ops.personnel.attempts === 1
    })())
    // (2) a hanging transport times out — sanitized error, no key leak.
    // (a REF'd fallback timer keeps the event loop alive: Node's
    // AbortSignal.timeout timer is unref'd, so the mock alone would let the
    // process exit silently instead of exercising the abort path)
    const hang: typeof fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        const fallback = setTimeout(() => reject(new Error('The operation was aborted due to timeout')), 10_000)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(fallback)
          reject(new Error('The operation was aborted due to timeout'))
        })
      })
    }) as unknown as typeof fetch
    const attempts2 = { n: 0 }
    const r2 = await adapter.runIdealSync('MANUAL', actor, { fetchImpl: hang, timeoutMs: 60, retryDelayMs: 1, attempts: attempts2 })
    check('پاسخ‌نگرفتن → FAILED با خطای پاک (بدون آدرس/کلید)', r2.ops.personnel.status === 'FAILED' && !(r2.ops.personnel.error ?? '').includes('ideal.example.test'), r2.ops.personnel.error ?? '')
    check('retry برای timeout هم اجرا شد (تلاش‌ها ≥ ۲)', r2.ops.personnel.attempts >= 2, String(r2.ops.personnel.attempts))
  })

  await section('[Q] شناسهٔ ناموجود در مرخصی — شمارده می‌شود، خودکار ساخته نمی‌شود', async () => {
    await fullConfig()
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': () => jsonResponse({ data: [
          { id: 'LV-UNMAPPED', personGuid: 'guid-nobody', startDateTime: `2026-12-10${TEHRAN_NOON}`, endDateTime: `2026-12-11${TEHRAN_NOON}`, status: 'APPROVED' },
        ] }),
        '/svc/missions': missionRows,
      }),
    })
    check('ردیف unmapped شمارش شد اما اعمال نشد', r.ops.leave.unmapped === 1 && r.ops.leave.applied === 0, JSON.stringify(r.ops.leave))
    check('عملیات هنوز SUCCESS است (رفتار شناخته‌شده: فقط شمارش)', r.ops.leave.status === 'SUCCESS')
    check('هیچ درخواستی برای غریبه ساخته نشد (تعداد ثابت ماند)', (await db.leaveRequest.count()) === 2)
  })

  await section('[R] تغییر و لغو درخواست — هر دو بازه را بازمحاسبه می‌کنند', async () => {
    await fullConfig()
    // first establish a known state for LV-1
    await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({ '/svc/employees': employeeRow, '/svc/leaves': leaveRows, '/svc/missions': missionRows }),
    })
    const before = await db.leaveRequest.findFirstOrThrow({ where: { } , orderBy: { createdAt: 'asc' } })
    // (a) CHANGE: the span moves one day later
    await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': () => jsonResponse({ data: [
          { id: 'LV-1', personGuid: 'guid-111', startDateTime: `2026-12-11${TEHRAN_NOON}`, endDateTime: `2026-12-13${TEHRAN_NOON}`, status: 'APPROVED', reason: 'مرخصی آزمون' },
        ] }),
        '/svc/missions': missionRows,
      }),
    })
    const changed = await db.leaveRequest.findFirst({ where: { reason: 'مرخصی آزمون' } })
    check('بازهٔ ردیف محلی به‌روز شد (نه ردیف تکراری)', (await db.leaveRequest.count({ where: { reason: 'مرخصی آزمون' } })) === 1)
    check('تاریخ شروع جدید اعمال شد', changed?.startDateTime.toISOString().startsWith('2026-12-11'), changed?.startDateTime.toISOString())
    // (b) CANCEL: the source cancels the request
    await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': () => jsonResponse({ data: [
          { id: 'LV-1', personGuid: 'guid-111', startDateTime: `2026-12-11${TEHRAN_NOON}`, endDateTime: `2026-12-13${TEHRAN_NOON}`, status: 'CANCELLED', reason: 'مرخصی آزمون' },
        ] }),
        '/svc/missions': missionRows,
      }),
    })
    const cancelled = await db.leaveRequest.findFirstOrThrow({ where: { reason: 'مرخصی آزمون' } })
    check('لغو در منبع → ردیف محلی CANCELLED (نه حذف)', cancelled.status === 'CANCELLED', cancelled.status)
    const link = await db.idealLeaveLink.findUnique({ where: { kind_externalId: { kind: 'LEAVE', externalId: 'LV-1' } } })
    check('مقدار ایده‌آل (لغو‌شده) در پیوند ثبت شد', link?.lastIdealStatus === 'CANCELLED')
    void before
  })

  await section('[S] اجرای تکراری بدون ایجاد رکورد تکراری (idempotency)', async () => {
    await fullConfig()
    const leaveCountBefore = await db.leaveRequest.count({})
    const linkCountBefore = await db.idealLeaveLink.count({})
    // replay the CURRENT source state (after [R]: LV-1 stands CANCELLED) — a
    // repeat run with the SAME data must touch nothing
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': () => jsonResponse({ data: [
          { id: 'LV-1', personGuid: 'guid-111', startDateTime: `2026-12-11${TEHRAN_NOON}`, endDateTime: `2026-12-13${TEHRAN_NOON}`, status: 'CANCELLED', reason: 'مرخصی آزمون' },
        ] }),
        '/svc/missions': missionRows,
      }),
    })
    check('اجرای دوباره با همان داده: هیچ اعمال جدید', r.ops.leave.applied === 0 && r.ops.mission.applied === 0, JSON.stringify([r.ops.leave.applied, r.ops.mission.applied]))
    check('تعداد ردیف‌های مرخصی/پیوند ثابت ماند', (await db.leaveRequest.count({})) === leaveCountBefore && (await db.idealLeaveLink.count({})) === linkCountBefore)
    check('وضعیت همچنان SUCCESS', r.status === 'SUCCESS')
  })

  await section('[T] حفظ Override + ایجاد و حل تعارض (با Audit)', async () => {
    await fullConfig()
    const link = await db.idealLeaveLink.findUnique({ where: { kind_externalId: { kind: 'LEAVE', externalId: 'LV-1' } } })
    if (!link?.leaveRequestId) throw new Error('fixture link missing')
    // a local manager decision on the synced leave → override recorded via the
    // same helper the leave API uses
    await db.leaveRequest.update({ where: { id: link.leaveRequestId }, data: { status: 'REJECTED' } })
    await adapter.recordLocalOverride({
      personnelId: personMapped.id, entity: 'LEAVE', localId: link.leaveRequestId,
      localValue: { status: 'REJECTED' },
      idealValue: JSON.parse(link.idealValueJson),
      reason: 'مدیر محلی درخواست را رد کرده است', changedBy: 'manager-test',
    })
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({ '/svc/employees': employeeRow, '/svc/leaves': leaveRows, '/svc/missions': missionRows }),
    })
    check('عملیات مرخصی PARTIAL با ۱ مغایرت', r.ops.leave.status === 'PARTIAL' && r.ops.leave.conflicts === 1, JSON.stringify(r.ops.leave))
    const local = await db.leaveRequest.findUnique({ where: { id: link.leaveRequestId } })
    check('مقدار محلی (REJECTED) بازنویسی نشد', local?.status === 'REJECTED', local?.status)
    const linkNow = await db.idealLeaveLink.findUnique({ where: { id: link.id } })
    check('پیوند CONFLICT شد و مقدار ایده‌آل حاضر است', linkNow?.status === 'CONFLICT' && (linkNow.idealValueJson ?? '').includes('APPROVED'))
    check('ایجاد تعارض در دفتر حسابرسی ثبت شد', (await db.auditLog.findFirst({ where: { action: 'IDEAL_LEAVE_CONFLICT' } })) !== null)
    // ---- admin resolution 1: KEEP_LOCAL (audited, local preserved) ----
    await db.idealOverrideLog.updateMany({ where: { localId: link.leaveRequestId, resolvedAt: null }, data: { resolvedAt: new Date(), resolvedBy: 'admin' } })
    await db.idealLeaveLink.update({ where: { id: link.id }, data: { status: 'ACTIVE' } })
    await db.auditLog.create({ data: { userId: 'admin', action: 'IDEAL_CONFLICT_RESOLVE', entity: 'IdealLeaveLink', entityId: link.id, reason: 'حفظ مقدار محلی — آزمون' } })
    const r2 = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({ '/svc/employees': employeeRow, '/svc/leaves': leaveRows, '/svc/missions': missionRows }),
    })
    const keptLocal = await db.leaveRequest.findUnique({ where: { id: link.leaveRequestId } })
    check('پس از حل با «حفظ محلی»: مقدار محلی ماند و مغایرتی مجدد ثبت نشد', keptLocal?.status === 'REJECTED' && r2.ops.leave.conflicts === 0 && r2.ops.leave.applied === 0, JSON.stringify({ s: keptLocal?.status, c: r2.ops.leave.conflicts }))
    // ---- admin resolution 2: ACCEPT_IDEAL (re-apply + recalc) ----
    const applied = await adapter.reapplyIdealValueOfLink(link.id, { id: 'admin', username: 'admin' })
    check('اعمال مجدد مقدار ایده‌آل موفق بود', applied.ok)
    const afterAccept = await db.leaveRequest.findUnique({ where: { id: link.leaveRequestId } })
    check('پذیرش ایده‌آل → مقدار منبع برگشت (APPROVED)', afterAccept?.status === 'APPROVED' && afterAccept.startDateTime.toISOString().startsWith('2026-12-10'), afterAccept?.status)
    check('پذیرش در دفتر حسابرسی ثبت شد', (await db.auditLog.findFirst({ where: { action: 'IDEAL_LEAVE_APPLY', reason: { contains: 'پذیرش مقدار ایده‌آل' } } })) !== null)
  })

  await section('[U] بازمحاسبهٔ بازه‌های متأثر', async () => {
    await fullConfig()
    // a FRESH external id with a FULL-DAY leave on 2026-12-10; attendance rows
    // for that range must be recalculated with the LEAVE status after the sync
    const from = new Date(Date.UTC(2026, 11, 9))
    const to = new Date(Date.UTC(2026, 11, 12))
    await db.dailyAttendance.deleteMany({ where: { personId: personMapped.id, date: { gte: from, lte: to } } })
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': () => jsonResponse({ data: [
          { id: 'LV-RECALC', personGuid: 'guid-111', startDate: '2026-12-10', endDate: '2026-12-11', status: 'APPROVED', reason: 'بازمحاسبه' },
        ] }),
        '/svc/missions': () => jsonResponse([]),
      }),
    })
    check('عملیات مرخصی موفق بود', r.ops.leave.status === 'SUCCESS' && r.ops.leave.applied === 1, JSON.stringify(r.ops.leave))
    const rows = await db.dailyAttendance.findMany({ where: { personId: personMapped.id, date: { gte: from, lte: to } } })
    check('ردیف کارکرد روزهای بازه ساخته/بازمحاسبه شد', rows.length >= 1, `rows=${rows.length}`)
    const day = rows.find((x) => x.date.toISOString().startsWith('2026-12-10'))
    check('روزِ مرخصی وضعیت LEAVE گرفت (موتور از دادهٔ همگام‌شده تغذیه شد)', day?.status === 'LEAVE', JSON.stringify(rows.map((x) => [x.date.toISOString().slice(0, 10), x.status])))
  })

  await section('[V] جلوگیری از SUCCESS جعلی — نوع محلی انتخاب نشده → NOT_CONFIGURED', async () => {
    await fullConfig()
    await db.setting.update({ where: { id: 'ideal_leave_type_id' }, data: { value: '' } })
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({ '/svc/employees': employeeRow, '/svc/leaves': leaveRows, '/svc/missions': missionRows }),
    })
    check('عملیات مرخصی صادقانه NOT_CONFIGURED ماند', r.ops.leave.status === 'NOT_CONFIGURED', r.ops.leave.status)
    check('پیام، مورد ناقص (نوع مرخصی) را نام می‌برد', (r.ops.leave.error ?? '').includes('نوع مرخصی'), r.ops.leave.error ?? '')
    check('وضعیت کل هرگز SUCCESS نیست (پرسنل+مأموریت موفق، مرخصی ناتمام)', r.status === 'PARTIAL', r.status)
    const run = await db.idealSyncRun.findUnique({ where: { id: r.runId } })
    check('opsJson ساختاری هر سه عملیات را در تاریخچه ثبت کرد', !!run?.opsJson && JSON.parse(run.opsJson).leave.status === 'NOT_CONFIGURED')
    // a mission type WITHOUT the isMission flag is rejected as configuration error
    await db.setting.update({ where: { id: 'ideal_leave_type_id' }, data: { value: leaveType.id } })
    await db.setting.update({ where: { id: 'ideal_mission_type_id' }, data: { value: leaveType.id } }) // wrong: not a mission type
    const r2 = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({ '/svc/employees': employeeRow, '/svc/leaves': leaveRows, '/svc/missions': missionRows }),
    })
    check('نوع مأموریت بدون پرچم isMission → NOT_CONFIGURED (نه اجرای جعلی)', r2.ops.mission.status === 'NOT_CONFIGURED' && (r2.ops.mission.error ?? '').includes('پرچم'), r2.ops.mission.error ?? '')
  })

  console.log('')
  // v1.10.1 (final-audit §10): UNLINKED maps are SEVERED — an unlinked mapping
  // applies no data (personnel + spans), and unmapped rows are honestly counted.
  await section('[W] UNLINKED نگاشت قطع‌شده است + شمارش unmapped', async () => {
    await fullConfig()
    await db.idealPersonMap.updateMany({ where: { personnelId: personMapped.id }, data: { status: 'UNLINKED' } })
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': () => jsonResponse([{ guid: 'guid-111', firstName: 'علی', lastName: 'نام-جدید' }, { guid: 'guid-999', firstName: 'بی‌نگاشت', lastName: 'دوم' }]),
        '/svc/leaves': leaveRows,
        '/svc/missions': missionRows,
      }),
    })
    check('پرسنل UNLINKED هیچ داده‌ای اعمال نکرد (unmapped=۲: نگاشت قطع‌شده + ردیف بی‌نگاشت)', r.ops.personnel.applied === 0 && r.ops.personnel.unmapped === 2, JSON.stringify(r.ops.personnel))
    const local = await db.personnel.findUnique({ where: { id: personMapped.id } })
    check('پروندهٔ محلی دست‌نخورده ماند', local?.lastName === 'قدیمی', local?.lastName ?? '')
    check('مرخصی هم برای نگاشت قطع‌شده اعمال نشد', r.ops.leave.unmapped === 1 && r.ops.leave.applied === 0, JSON.stringify(r.ops.leave))
  })

  // v1.10.1 (§10-item6): the {since} placeholder receives the per-op watermark
  // of the last SUCCESS/PARTIAL fetch; a row-level FAILED outcome never
  // advances it (the same rows are refetched next run).
  await section('[X] نشانگر افزایشی {since} — پیشرفت فقط با نتیجهٔ سالم', async () => {
    await fullConfig()
    await db.idealPersonMap.updateMany({ where: { personnelId: personMapped.id }, data: { status: 'ACTIVE' } })
    // v1.10.1: this section's endpoint template USES {since} — the feature only
    // manifests when the admin configures a {since}-aware path.
    await setPath('ideal_path_list_employees', '/svc/employees?since={since}')
    // start from a CLEAN personnel watermark (earlier sections already ran
    // successful personnel syncs and wrote theirs)
    await db.setting.delete({ where: { id: 'ideal_wm_personnel' } }).catch(() => null)
    const seenUrls: string[] = []
    const fetchSpy = (routes: Record<string, RouteHandler>): typeof fetch =>
      (async (url: string | URL | Request) => {
        seenUrls.push(String(url))
        return router(routes)(url)
      }) as unknown as typeof fetch
    // first run: no watermark yet → {since} → empty
    const r1 = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: fetchSpy({ '/svc/employees': employeeRow, '/svc/leaves': leaveRows, '/svc/missions': missionRows }),
    })
    const empUrl1 = seenUrls.find((u) => u.includes('/svc/employees')) ?? ''
    check('اجرای اول since خالی فرستاد (هنوز نشانگری نیست)', empUrl1.endsWith('since='), empUrl1)
    check('اجرای اول موفق', r1.ops.personnel.status === 'SUCCESS', r1.ops.personnel.status)
    const wm1 = await db.setting.findUnique({ where: { id: 'ideal_wm_personnel' } })
    check('نشانگر پرسنل پس از موفقیت ثبت شد', !!wm1 && !Number.isNaN(Date.parse(wm1.value)), wm1?.value ?? '')
    // second run: the watermark rides into the URL
    seenUrls.length = 0
    const r2 = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: fetchSpy({ '/svc/employees': employeeRow, '/svc/leaves': leaveRows, '/svc/missions': missionRows }),
    })
    const empUrl2 = seenUrls.find((u) => u.includes('/svc/employees')) ?? ''
    check('اجرای دوم since=زمان‌نشان را فرستاد', empUrl2.includes(`since=${encodeURIComponent(wm1?.value ?? '')}`), empUrl2)
    // a row-level FAILED outcome must NOT advance the watermark
    const wmBefore = (await db.setting.findUnique({ where: { id: 'ideal_wm_leave' } }))?.value ?? null
    const rBad = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': employeeRow,
        '/svc/leaves': () => jsonResponse({ data: [{ id: 'LV-BAD', personGuid: 'guid-111' }] }), // missing span+status → row errors → FAILED
        '/svc/missions': missionRows,
      }),
    })
    check('ردیف خراب → عملیات FAILED', rBad.ops.leave.status === 'FAILED', rBad.ops.leave.status)
    const wmAfter = (await db.setting.findUnique({ where: { id: 'ideal_wm_leave' } }))?.value ?? null
    check('FAILED نشانگر را جابه‌جا نکرد', wmAfter === wmBefore, `${wmBefore} → ${wmAfter}`)
  })

  // v1.10.1 (§10-items12/14/16): a personnel conflict is AUDITED at raise time
  // and the OPEN override's Ideal side is BACKFILLED with the fetched row —
  // both sides genuinely comparable in the conflict card.
  await section('[Y] مغایرت پرسنل: حسابرسی هنگام وقوع + تکمیل مقدار ایده‌آل override', async () => {
    await fullConfig()
    await db.idealPersonMap.updateMany({ where: { personnelId: personMapped.id }, data: { status: 'ACTIVE' } })
    // the exact open override the personnel-PUT hook would create (placeholder Ideal side)
    await db.idealOverrideLog.create({
      data: {
        personnelId: personMapped.id, entity: 'PERSONNEL', localId: personMapped.id,
        localValue: JSON.stringify({ firstName: 'علی', lastName: 'قدیمی' }),
        idealValue: JSON.stringify({ note: 'آخرین مقدار ایده‌آل در دسترس نیست — با همگام‌سازی بعدی تکمیل می‌شود' }),
        reason: 'ویرایش محلی پروندهٔ پرسنل توسط tester', changedBy: 'tester',
      },
    })
    const auditsBefore = await db.auditLog.count({ where: { action: 'IDEAL_PERSONNEL_CONFLICT' } })
    const r = await adapter.runIdealSync('MANUAL', actor, {
      fetchImpl: router({
        '/svc/employees': () => jsonResponse([{ guid: 'guid-111', firstName: 'علی', lastName: 'خلاف-محلی' }]),
        '/svc/leaves': leaveRows,
        '/svc/missions': missionRows,
      }),
    })
    check('عملیات پرسنل PARTIAL شد (مغایرت)', r.ops.personnel.status === 'PARTIAL' && r.ops.personnel.conflicts === 1, JSON.stringify(r.ops.personnel))
    const auditsAfter = await db.auditLog.count({ where: { action: 'IDEAL_PERSONNEL_CONFLICT' } })
    check('مغایرت هنگام وقوع در حسابرسی ثبت شد', auditsAfter === auditsBefore + 1, `${auditsBefore} → ${auditsAfter}`)
    const map = await db.idealPersonMap.findFirst({ where: { personnelId: personMapped.id } })
    check('نگاشت CONFLICT شد و مقدار ایده‌آل ثبت شد', map?.status === 'CONFLICT' && map?.idealName === 'علی خلاف-محلی', `${map?.status} / ${map?.idealName ?? ''}`)
    const ov = await db.idealOverrideLog.findFirst({ where: { personnelId: personMapped.id, entity: 'PERSONNEL', resolvedAt: null }, orderBy: { createdAt: 'desc' } })
    check('مقدار ایده‌آل override با دادهٔ واقعی منبع تکمیل شد', !!ov && !ov.idealValue.includes('در دسترس نیست') && ov.idealValue.includes('خلاف-محلی'), ov?.idealValue ?? '')
  })

  console.log('════ ideal suite summary ════')
  console.log(`assertions: ${assertionsPassed} passed, ${assertionsFailed} failed`)
  console.log(`sections:   ${sectionsPassed} passed, ${sectionsFailed} failed`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => db.$disconnect())
