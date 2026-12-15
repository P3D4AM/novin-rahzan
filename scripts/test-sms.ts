/**
 * v1.9.3 test suite — SMS / ParsGreen (§9): client per the official docs,
 * template rendering, outbox dedupe, backoff dispatch, UNKNOWN-direction
 * honesty. Automated tests use a LOCAL MOCK HTTP server (HOZOR_SMS_URL) —
 * a mock pass is never presented as a real send (the release notes state
 * this explicitly).
 *
 * Run: npx tsx scripts/test-sms.ts
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as http from 'http'
import * as path from 'path'
import { generateTestDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = path.resolve(__dirname, '.test-sms-tmp')
fs.mkdirSync(TMP, { recursive: true })

let assertionsPassed = 0
let assertionsFailed = 0
let sectionsPassed = 0
let sectionsFailed = 0
let currentSectionFailed = false

function section(t: string) {
  console.log(`\n━━━ ${t}`)
  currentSectionFailed = false
}
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { assertionsPassed++; console.log(`  ✔ ${name}`) }
  else {
    assertionsFailed++; currentSectionFailed = true
    console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`)
  }
}
async function runSection(t: string, body: () => Promise<void>) {
  section(t)
  try { await body() } catch (err) {
    currentSectionFailed = true
    console.log(`  ✘ SECTION CRASHED: ${(err as Error)?.stack ?? err}`)
  }
  if (currentSectionFailed) sectionsFailed++
  else sectionsPassed++
}

const TEHRAN = (y: number, m: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi) - 3.5 * 3600 * 1000)

async function main() {
  // ---- DB FIRST (v1.10.0-audit fix): the throwaway DB is pushed and
  // DATABASE_URL is set BEFORE any src/lib import — src/lib/sms transitively
  // imports src/lib/db, whose module-level PrismaClient otherwise captures a
  // STALE shell DATABASE_URL (a real dev-environment hazard: with an exported
  // DATABASE_URL pointing at an empty/foreign DB, every db-backed section
  // crashed with "table does not exist").
  const DB_PATH = generateTestDatabasePath(TMP)
  const DB_URL = sqliteUrl(DB_PATH)
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL }, timeout: 180_000, stdio: 'pipe' })
  process.env.DATABASE_URL = DB_URL

  /* ---------------- [pure] template + client ---------------- */
  const { renderSmsTemplate, parseSmsMaxAttempts, smsBackoffSeconds, parsgreenSendSms, PARSGREEN_SEND_URL } = await import('../src/lib/sms')

  await runSection('۱. قالب پیامک: متغیرها جایگزین می‌شوند؛ ناشناخته‌ها دست‌نخورده می‌مانند', async () => {
    const tpl = 'کارمند: {{firstName}} {{lastName}}\nورود: {{time}}\nتاریخ: {{date}}\nدستگاه: {{device}}\nدپارتمان: {{department}}\nجهت: {{direction}}'
    const out = renderSmsTemplate(tpl, { firstName: 'علی', lastName: 'رضایی', time: '07:58', date: '1405/09/17', device: 'دفتر مرکزی', department: 'فروش', direction: 'ورود' })
    check('همهٔ متغیرهای سند جایگزین می‌شوند', out.includes('علی رضایی') && out.includes('07:58') && out.includes('1405/09/17') && out.includes('دفتر مرکزی') && out.includes('فروش') && out.includes('ورود'))
    check('متغیر ناشناخته دست‌نخورده می‌ماند (مدیر خودش اصلاح می‌کند)', renderSmsTemplate('{{foo}} {{time}}', { time: '08:00' }) === '{{foo}} 08:00')
    check('قالب خالی → متن خالی', renderSmsTemplate('', { time: 'x' }) === '')
  })

  await runSection('۲. تنظیمات تلاش مجدد: محدود و قابل‌کنترل', async () => {
    check('پیش‌فرض ۵ تلاش', parseSmsMaxAttempts(undefined) === 5)
    check('دامنهٔ ۱..۱۰ اعمال می‌شود', parseSmsMaxAttempts('0') === 1 && parseSmsMaxAttempts('99') === 10 && parseSmsMaxAttempts('3') === 3)
    check('مقدار خراب → پیش‌فرض امن', parseSmsMaxAttempts('abc') === 5)
    check('زمان‌بندی Backoff نمایی: 1m/5m/15m/1h/4h', smsBackoffSeconds(1) === 60 && smsBackoffSeconds(2) === 300 && smsBackoffSeconds(3) === 900 && smsBackoffSeconds(4) === 3600 && smsBackoffSeconds(5) === 14400)
    check('فراتر از جدول → آخرین مقدار', smsBackoffSeconds(9) === 14400)
  })

  await runSection('۳. کلاینت پارس‌گرین: دقیقاً مطابق مستند رسمی (mock fetch)', async () => {
    // success shape — the capture lives on an OBJECT property so no TS control-
    // flow analysis narrows it to its initializer's type (never) on any TS
    // version the CI resolves
    const capturedRef: { v: { url: string; headers: Record<string, string>; body: unknown } | null } = { v: null }
    const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedRef.v = { url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null }
      return {
        status: 200, ok: true, text: async () => JSON.stringify({
          SuccessCount: 1, DataList: [{ SendStatus: 0, Mobile: '09120000000', ReqID: '146205132118171224' }],
          R_Success: true, R_Code: 0, R_Error: null, R_Message: 'پیام شما در لیست ارسال قرار گرفت',
        }),
      }
    }) as unknown as typeof fetch
    const r1 = await parsgreenSendSms({ apiKey: 'KEY-123', sender: '1000200', body: 'سلام', phones: ['09120000000'], fetchImpl: okFetch })
    check('ارسال موفق: ok=true و ReqID ثبت می‌شود', r1.ok === true && r1.reqIds['09120000000'] === '146205132118171224')
    check('آدرس Endpoint رسمی ثابت است (بدون حدس)', PARSGREEN_SEND_URL === 'https://sms.parsgreen.ir/Apiv2/Message/SendSms')
    // v1.10.0-audit (§5): the exact REQUEST contract per the official docs
    check('قرارداد درخواست: هدر Authorization دقیقاً «basic apikey:<کلید>»', capturedRef.v?.headers.Authorization === 'basic apikey:KEY-123', JSON.stringify(capturedRef.v?.headers))
    check('قرارداد درخواست: بدنه دقیقاً {SmsBody, Mobiles, SmsNumber}', !!capturedRef.v?.body && JSON.stringify(Object.keys(capturedRef.v.body as object).sort()) === JSON.stringify(['Mobiles', 'SmsBody', 'SmsNumber']) && (capturedRef.v.body as { SmsBody: string }).SmsBody === 'سلام', JSON.stringify(capturedRef.v?.body))
    check('قرارداد درخواست: آدرس فراخوانی همان Endpoint رسمی است', capturedRef.v?.url === PARSGREEN_SEND_URL, capturedRef.v?.url ?? '')
    // provider-side rejection shape
    const failFetch = (async () => ({
      status: 200, ok: true, text: async () => JSON.stringify({ R_Success: false, R_Code: 12, R_Error: 'InvalidApiKey', R_Message: 'کلید نامعتبر' }),
    })) as unknown as typeof fetch
    const r2 = await parsgreenSendSms({ apiKey: 'BAD', body: 'x', phones: ['09120000000'], fetchImpl: failFetch })
    check('خطای سرویس: پیام سرویس بازگردانده می‌شود (بدون کلید)', r2.ok === false && (r2.error ?? '').includes('InvalidApiKey') && !JSON.stringify(r2).includes('BAD'))
    // transport failure
    const deadFetch = (async () => { throw new Error('timeout') }) as unknown as typeof fetch
    const r3 = await parsgreenSendSms({ apiKey: 'K', body: 'x', phones: ['09120000000'], fetchImpl: deadFetch })
    check('خطای شبکه: sanitized و بدون شکست استثنا', r3.ok === false && (r3.error ?? '').includes('ارتباط'))
    // validation
    check('بدون کلید → خطای صریح (ارسال جعلی نمی‌شود)', (await parsgreenSendSms({ apiKey: '', body: 'x', phones: ['09'] , fetchImpl: okFetch })).ok === false)
    check('بدون گیرنده → خطای صریح', (await parsgreenSendSms({ apiKey: 'K', body: 'x', phones: [], fetchImpl: okFetch })).ok === false)
    void capturedRef
  })

  await runSection('۳ب. مهلت پاسخ (timeout): خطای پاک‌شده، بدون افشای کلید، بدون هنگ', async () => {
    // a transport that HANGS: the ref'd fallback keeps the event loop alive
    // (AbortSignal.timeout timers are unref'd in Node) and the abort rejects
    const hangFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        const fallback = setTimeout(() => reject(new Error('The operation was aborted due to timeout')), 10_000)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(fallback)
          reject(new Error('The operation was aborted due to timeout'))
        })
      })
    }) as unknown as typeof fetch
    const r = await parsgreenSendSms({ apiKey: 'KEY-TIMEOUT', body: 'x', phones: ['09120000000'], fetchImpl: hangFetch, timeoutMs: 80 })
    check('پاسخ‌نگرفتن: ok=false (نه حالت موفق جعلی)', r.ok === false)
    check('خطای timeout پاک‌سازی شده و کلید در آن نیست', (r.error ?? '').includes('ارتباط') && !JSON.stringify(r).includes('KEY-TIMEOUT'), r.error ?? '')
  })

  /* ---------------- [db] outbox: dedupe + dispatch ---------------- */
  const { db } = await import('../src/lib/db')
  const { enqueuePunchSmsCatchUp, dispatchSmsOutbox } = await import('../src/lib/sms')

  // local mock provider (the REAL endpoint shape, answers configurable)
  let mockMode: 'ok' | 'fail' = 'ok'
  let mockRequests = 0
  const mockServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      mockRequests++
      res.setHeader('Content-Type', 'application/json')
      if (mockMode === 'ok') {
        try {
          const b = JSON.parse(body) as { Mobiles?: string[] }
          res.end(JSON.stringify({
            SuccessCount: b.Mobiles?.length ?? 0,
            DataList: (b.Mobiles ?? []).map((m) => ({ SendStatus: 0, Mobile: m, ReqID: `mock-${mockRequests}-${m}` })),
            R_Success: true, R_Code: 0, R_Error: null, R_Message: 'mock ok',
          }))
        } catch {
          res.end(JSON.stringify({ R_Success: false, R_Code: -1, R_Error: 'bad json', R_Message: null }))
        }
      } else {
        res.end(JSON.stringify({ R_Success: false, R_Code: 7, R_Error: 'MOCK_UNAVAILABLE', R_Message: 'سرویس موقتاً در دسترس نیست' }))
      }
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
  const mockPort = (mockServer.address() as { port: number }).port
  process.env.HOZOR_SMS_URL = `http://127.0.0.1:${mockPort}/Apiv2/Message/SendSms`

  try {
    await runSection('۴. صف ارسال: ضدتکرار ساختاری + صداقت جهت (گیرندگان = کاربران سیستم)', async () => {
      // settings + person + RECIPIENTS (system users; multi-phone) + punches
      for (const [id, value] of [
        ['sms_enabled', 'true'], ['sms_api_key', 'TEST-KEY'], ['sms_sender', '1000200'],
        ['sms_template_in', 'ورود {{firstName}} {{lastName}} - {{time}}'], ['sms_template_out', 'خروج {{firstName}} {{lastName}} - {{time}}'],
      ] as const) {
        await db.setting.create({ data: { id, value } })
      }
      const person = await db.personnel.create({ data: { personnelCode: 'S100', firstName: 'مریم', lastName: 'حسینی', pin: '9955', qrToken: 'q-sms' } })
      // v1.10.0 (§6): recipients watch THIS person (PERSONS mode) with two
      // phones: rec1 gets IN+OUT, rec2 gets IN only (the old per-phone onOut
      // expectation preserved via a second recipient)
      await db.smsRecipient.create({ data: { phonesJson: JSON.stringify(['09120000001']), onIn: true, onOut: true, watchMode: 'PERSONS', watchJson: JSON.stringify([person.id]) } })
      await db.smsRecipient.create({ data: { phonesJson: JSON.stringify(['09120000002']), onIn: true, onOut: false, watchMode: 'PERSONS', watchJson: JSON.stringify([person.id]) } })
      const inPunch = await db.punchRecord.create({ data: { personId: person.id, timestamp: TEHRAN(2026, 12, 7, 8), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      const outPunch = await db.punchRecord.create({ data: { personId: person.id, timestamp: TEHRAN(2026, 12, 7, 17), direction: 'AUTO', effectiveDirection: 'OUT', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      const unknownPunch = await db.punchRecord.create({ data: { personId: person.id, timestamp: TEHRAN(2026, 12, 7, 12), direction: 'AUTO', effectiveDirection: null, directionSource: 'UNKNOWN', source: 'DEVICE' } })

      const r1 = await enqueuePunchSmsCatchUp({ personId: person.id, since: TEHRAN(2026, 12, 7, 0) })
      // IN punch → both phones (2); OUT punch → phone1 only (onOut=false for phone2); UNKNOWN → none
      check('صف: ورود به ۲ شماره، خروج به ۱ شماره، نامشخص به هیچ', r1.enqueued === 3 && r1.skippedUnknown === 1, JSON.stringify(r1))
      // THE core dedupe: re-running the catch-up (a re-sync, a scheduler pass,
      // a re-received punch) must NOT create a single duplicate row
      const r2 = await enqueuePunchSmsCatchUp({ personId: person.id, since: TEHRAN(2026, 12, 7, 0) })
      const total = await db.smsOutbox.count({})
      check('اجرای مجدد catch-up هیچ پیام تکراری نمی‌سازد', r2.enqueued === 0 && total === 3, `enqueued2=${r2.enqueued} total=${total}`)
      const bodies = await db.smsOutbox.findMany({})
      check('متن پیامک از قالب رندر شده است', bodies.every((b) => b.body.includes('مریم حسینی')))
      check('شناسهٔ یکتا (punchId, phone) رعایت شده', new Set(bodies.map((b) => `${b.punchId}|${b.phone}`)).size === 3)
      void inPunch; void outPunch; void unknownPunch
    })

    await runSection('۵. ارسال موفق + Backoff + اتمام تلاش‌ها (mock server)', async () => {
      mockMode = 'ok'
      const s1 = await dispatchSmsOutbox(new Date())
      check('dispatch: هر ۳ پیام ارسال شد (SENT + ReqID)', s1.sent === 3 && s1.due === 3, JSON.stringify(s1))
      const sent = await db.smsOutbox.findMany({ where: { status: 'SENT' } })
      check('شناسهٔ سرویس (ReqID) ثبت شد', sent.every((m) => !!m.providerMessageId && m.providerMessageId.startsWith('mock-')))
      check('زمان ارسال ثبت شد', sent.every((m) => !!m.sentAt))

      // a failing message: backoff then exhaust
      const person2 = await db.personnel.create({ data: { personnelCode: 'S200', firstName: 'دوم', lastName: 'تست', pin: '9956', qrToken: 'q-sms2' } })
      await db.smsRecipient.create({ data: { phonesJson: JSON.stringify(['09120000009']), onIn: true, onOut: true, watchMode: 'PERSONS', watchJson: JSON.stringify([person2.id]) } })
      await db.punchRecord.create({ data: { personId: person2.id, timestamp: TEHRAN(2026, 12, 8, 8), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      await enqueuePunchSmsCatchUp({ personId: person2.id, since: TEHRAN(2026, 12, 8, 0) })
      mockMode = 'fail'
      const now = new Date()
      const f1 = await dispatchSmsOutbox(now)
      const row1 = await db.smsOutbox.findFirstOrThrow({ where: { phone: '09120000009' } })
      check('شکست اول: attempts=1 و زمان تلاش بعدی با Backoff (۶۰ ثانیه)', f1.failed === 1 && row1.attempts === 1 && row1.status === 'PENDING' && row1.nextAttemptAt.getTime() === now.getTime() + 60_000)
      check('خطای سرویس ثبت شد (بدون افشای کلید)', (row1.error ?? '').includes('MOCK_UNAVAILABLE') && !(row1.error ?? '').includes('TEST-KEY'))
      // attempt 2..5 → exhausted (each pass runs at the row's OWN nextAttemptAt)
      for (let i = 2; i <= 5; i++) {
        const cur = await db.smsOutbox.findFirstOrThrow({ where: { phone: '09120000009' } })
        await dispatchSmsOutbox(new Date(cur.nextAttemptAt.getTime() + 1000))
      }
      const row2 = await db.smsOutbox.findFirstOrThrow({ where: { phone: '09120000009' } })
      check('پس از حداکثر تلاش: FAILED (نه حلقهٔ بی‌نهایت)', row2.status === 'FAILED' && row2.attempts === 5)
      // due-bound: a not-yet-due message is NOT picked
      mockMode = 'ok'
      const s2 = await dispatchSmsOutbox(new Date())
      check('پیام رسیده به FAILED دوباره ارسال نمی‌شود', s2.due === 0, JSON.stringify(s2))
    })

    await runSection('۶. خاموش بودن سرویس: هیچ صف/ارسالی رخ نمی‌دهد', async () => {
      await db.setting.update({ where: { id: 'sms_enabled' }, data: { value: 'false' } })
      const person3 = await db.personnel.create({ data: { personnelCode: 'S300', firstName: 'سوم', lastName: 'تست', pin: '9957', qrToken: 'q-sms3' } })
      await db.smsRecipient.create({ data: { phonesJson: JSON.stringify(['09120000008']), onIn: true, onOut: true, watchMode: 'PERSONS', watchJson: JSON.stringify([person3.id]) } })
      await db.punchRecord.create({ data: { personId: person3.id, timestamp: TEHRAN(2026, 12, 9, 8), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      const r = await enqueuePunchSmsCatchUp({ personId: person3.id, since: TEHRAN(2026, 12, 9, 0) })
      const s = await dispatchSmsOutbox(new Date())
      check('با sms_enabled=false: صف خالی و dispatch کاری نمی‌کند', r.enqueued === 0 && s.due === 0)
    })
    await runSection('۷. گیرندهٔ چندشماره‌ای + دامنه‌های watch (SELF/DEPARTMENTS/ALL)', async () => {
      await db.setting.update({ where: { id: 'sms_enabled' }, data: { value: 'true' } }).catch(() => db.setting.create({ data: { id: 'sms_enabled', value: 'true' } }))
      // one recipient with MULTIPLE phones watching via DEPARTMENTS
      const dept = await db.department.create({ data: { name: 'پیامک-دپارتمان' } })
      const personA = await db.personnel.create({ data: { personnelCode: 'S400', firstName: 'چهارم', lastName: 'تست', pin: '9958', qrToken: 'q-s4', departmentId: dept.id } })
      const userA = await db.user.create({ data: { username: 'watcher', passwordHash: 'x', role: 'EMPLOYEE', fullName: 'ناظر', personnelId: personA.id } })
      await db.smsRecipient.create({ data: { userId: userA.id, phonesJson: JSON.stringify(['09121110001', '09121110002']), onIn: true, onOut: false, watchMode: 'DEPARTMENTS', watchJson: JSON.stringify([dept.id]) } })
      await db.punchRecord.create({ data: { personId: personA.id, timestamp: TEHRAN(2026, 12, 10, 8), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      await db.punchRecord.create({ data: { personId: personA.id, timestamp: TEHRAN(2026, 12, 10, 17), direction: 'AUTO', effectiveDirection: 'OUT', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      const r = await enqueuePunchSmsCatchUp({ personId: personA.id, since: TEHRAN(2026, 12, 10, 0) })
      check('گیرندهٔ چندشماره‌ای: ورود به هر دو شماره', r.enqueued === 2, JSON.stringify(r))
      const bodies = await db.smsOutbox.findMany({ where: { phone: { in: ['09121110001', '09121110002'] } } })
      check('هر دو شماره فقط ورود گرفتند (onOut=false)', bodies.length === 2 && bodies.every((b) => b.direction === 'IN'))
      // watchMode SELF: a recipient user linked to their own person (its OWN
      // person row — User.personnelId is unique)
      const personSelf = await db.personnel.create({ data: { personnelCode: 'S402', firstName: 'ناظر', lastName: 'خود', pin: '9960', qrToken: 'q-s6' } })
      const userSelf = await db.user.create({ data: { username: 'selfwatch', passwordHash: 'x', role: 'EMPLOYEE', fullName: 'خود', personnelId: personSelf.id } })
      await db.smsRecipient.create({ data: { userId: userSelf.id, phonesJson: JSON.stringify(['09121110003']), onIn: true, onOut: true, watchMode: 'SELF', watchJson: '[]' } })
      const personB = await db.personnel.create({ data: { personnelCode: 'S401', firstName: 'پنجم', lastName: 'تست', pin: '9959', qrToken: 'q-s5' } })
      await db.punchRecord.create({ data: { personId: personB.id, timestamp: TEHRAN(2026, 12, 10, 8), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      const rB = await enqueuePunchSmsCatchUp({ personId: personB.id, since: TEHRAN(2026, 12, 10, 0) })
      check('SELF فقط تردد شخص خودِ کاربر را می‌گیرد (غریبه پیام نمی‌گیرد)', rB.enqueued === 0, JSON.stringify(rB))
      await db.punchRecord.create({ data: { personId: personSelf.id, timestamp: TEHRAN(2026, 12, 10, 9), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      const rSelf = await enqueuePunchSmsCatchUp({ personId: personSelf.id, since: TEHRAN(2026, 12, 10, 0) })
      check('SELF تردد شخصِ خودِ کاربر را می‌گیرد', rSelf.enqueued === 1, JSON.stringify(rSelf))
    })

    await runSection('۸. کلید API در سکون رمزنگاری می‌شود (readSmsApiKey)', async () => {
      const { encryptSecret, isEncryptedSecret } = await import('../src/lib/secret-box')
      const { readSmsApiKey } = await import('../src/lib/sms')
      const enc = encryptSecret('TEST-KEY')
      check('مقدار رمزشده با پیشوند enc:v1: ذخیره می‌شود', isEncryptedSecret(enc))
      // the v1.10.0 write path: storing the key ENCRYPTS it first
      await db.setting.update({ where: { id: 'sms_api_key' }, data: { value: enc } })
      const rawRow = await db.setting.findUnique({ where: { id: 'sms_api_key' } })
      check('DB خام مقدار enc:v1 دارد (متن خام کلید در DB نیست)', isEncryptedSecret(rawRow?.value ?? '') && !(rawRow?.value ?? '').includes('TEST-KEY'))
      check('readSmsApiKey همان کلید را decrypt می‌کند', readSmsApiKey(rawRow?.value) === 'TEST-KEY')
      check('readSmsApiKey مقدار legacy خام را عبور می‌دهد', readSmsApiKey('PLAIN-OLD') === 'PLAIN-OLD')
      check('readSmsApiKey بدون کلید خالی برمی‌گرداند', readSmsApiKey(undefined) === '')
    })

    await runSection('۹. غلط املایی «پارس گرین» در UI + راهنمای متغیرها', async () => {
      const { readFileSync } = await import('fs')
      const ui = readFileSync(path.join(ROOT, 'src/components/app/settings-view.tsx'), 'utf-8')
      check('UI دیگر «پارزگرین» ندارد', !ui.includes('پارزگرین'))
      check('UI املای درست «پارس گرین» دارد', ui.includes('پارس گرین'))
      const { renderSmsTemplate } = await import('../src/lib/sms')
      const rendered = renderSmsTemplate('ورود {{firstName}} {{lastName}} {{time}} {{date}} {{direction}} {{device}} {{department}}', {
        firstName: 'مریم', lastName: 'حسینی', time: '۰۸:۳۲', date: '۱۴۰۵/۰۹/۱۲', direction: 'ورود', device: 'د۱', department: 'فروش',
      })
      check('همهٔ متغیرهای راهنما واقعاً رندر می‌شوند', rendered === 'ورود مریم حسینی ۰۸:۳۲ ۱۴۰۵/۰۹/۱۲ ورود د۱ فروش')
      check('متغیر ناشناخته عیناً باقی می‌ماند (بی‌صدا حذف نمی‌شود)', renderSmsTemplate('{{unknown}}', {}) === '{{unknown}}')
      check('پیش‌فرض قالب ورود متغیرهای استاندارد را دارد', (await import('../src/lib/sms')).SMS_SETTING_DEFAULTS.sms_template_in.includes('{{firstName}}') && (await import('../src/lib/sms')).SMS_SETTING_DEFAULTS.sms_template_in.includes('{{time}}'))
    })

    // v1.10.1 (final-audit §5-item2): an EMPTY/whitespace stored template falls
    // back to the real Persian default — a fresh install (or a legacy cleared
    // row) must never render blank SMS; the fallback is in readSettings (the
    // same helper the settings GET and the enqueue path use).
    await runSection('۱۰. قالب خالی در DB → قالب پیش‌فرض واقعی (هرگز پیامک سفید)', async () => {
      await db.setting.update({ where: { id: 'sms_enabled' }, data: { value: 'true' } })
      // whitespace-only legacy rows for BOTH templates
      await db.setting.update({ where: { id: 'sms_template_in' }, data: { value: '   ' } })
      await db.setting.update({ where: { id: 'sms_template_out' }, data: { value: '' } })
      const person10 = await db.personnel.create({ data: { personnelCode: 'S500', firstName: 'قالب', lastName: 'پیش‌فرض', pin: '9961', qrToken: 'q-s10' } })
      await db.smsRecipient.create({ data: { phonesJson: JSON.stringify(['09121110010']), onIn: true, onOut: true, watchMode: 'PERSONS', watchJson: JSON.stringify([person10.id]) } })
      await db.punchRecord.create({ data: { personId: person10.id, timestamp: TEHRAN(2026, 12, 11, 8), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      await db.punchRecord.create({ data: { personId: person10.id, timestamp: TEHRAN(2026, 12, 11, 17), direction: 'AUTO', effectiveDirection: 'OUT', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      const r = await enqueuePunchSmsCatchUp({ personId: person10.id, since: TEHRAN(2026, 12, 11, 0) })
      check('قالب خالی مانع صف‌شدن نشد (پیش‌فرض جایگزین شد)', r.enqueued === 2, JSON.stringify(r))
      const rows = await db.smsOutbox.findMany({ where: { phone: '09121110010' } })
      check('بدنهٔ پیامک از قالب پیش‌فرض واقعی رندر شد (نه سفید)', rows.length === 2 && rows.every((x) => x.body.includes('کارمند') && x.body.includes('قالب پیش‌فرض') && x.body.trim().length > 10), JSON.stringify(rows.map((x) => x.body)))
      check('skippedBlank فقط برای بدنهٔ واقعاً خالی است (اینجا صفر)', r.skippedBlank === 0, JSON.stringify(r))
      // and a DIRECT blank guard: a template of only-unknown whitespace-vars —
      // the render of the DEFAULT can never be empty, so nothing to queue blank
      await db.setting.update({ where: { id: 'sms_template_in' }, data: { value: '{{firstName}} {{lastName}}' } })
      await db.setting.update({ where: { id: 'sms_template_out' }, data: { value: 'خروج {{firstName}}' } })
    })

    // v1.10.1 (final-audit §5-item10): RE-INTERLOCK AT ENQUEUE — the watch set
    // is checked against the recipient user's CURRENT org scope on every pass;
    // a manager whose scope shrank after the row was saved stops receiving
    // out-of-scope SMS immediately (the write-time interlock alone went stale).
    await runSection('۱۱. بازرسی دامنه هنگام صف‌شدن (scope کوچک‌شده → توقف فوری)', async () => {
      const deptX = await db.department.create({ data: { name: 'بخش ایکس (پیامک)' } })
      const deptY = await db.department.create({ data: { name: 'بخش وای (پیامک)' } })
      await db.role.create({ data: { slug: 'sms-mgr-scoped', name: 'مدیر دامنه‌دار پیامک', permissionsJson: JSON.stringify(['attendance.view']), scopeType: 'DEPARTMENTS', scopeDepartmentIds: JSON.stringify([deptX.id]) } })
      const personIn = await db.personnel.create({ data: { personnelCode: 'S601', firstName: 'داخل', lastName: 'دامنه', pin: '9962', departmentId: deptX.id } })
      const personOut = await db.personnel.create({ data: { personnelCode: 'S602', firstName: 'خارج', lastName: 'دامنه', pin: '9963', departmentId: deptY.id } })
      const mgr = await db.user.create({ data: { username: 'smsmgr', passwordHash: 'x', role: 'sms-mgr-scoped', fullName: 'مدیر پیامک' } })
      // the STALE row: watch set names the OUT-OF-SCOPE person (saved when the
      // manager's role still covered deptY — the write-time interlock passed
      // back then; the scope has since shrunk)
      await db.smsRecipient.create({ data: { userId: mgr.id, phonesJson: JSON.stringify(['09121110011']), onIn: true, onOut: true, watchMode: 'PERSONS', watchJson: JSON.stringify([personOut.id, personIn.id]) } })
      await db.punchRecord.create({ data: { personId: personOut.id, timestamp: TEHRAN(2026, 12, 12, 8), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      await db.punchRecord.create({ data: { personId: personIn.id, timestamp: TEHRAN(2026, 12, 12, 9), direction: 'AUTO', effectiveDirection: 'IN', directionSource: 'SEQUENCE', source: 'DEVICE' } })
      const rOut = await enqueuePunchSmsCatchUp({ personId: personOut.id, since: TEHRAN(2026, 12, 12, 0) })
      check('تردد خارج از دامنهٔ فعلی مدیر صف نمی‌شود', rOut.enqueued === 0 && rOut.skippedOutOfScope >= 1, JSON.stringify(rOut))
      const rIn = await enqueuePunchSmsCatchUp({ personId: personIn.id, since: TEHRAN(2026, 12, 12, 0) })
      check('تردد داخل دامنه همچنان صف می‌شود', rIn.enqueued === 1, JSON.stringify(rIn))
      const outboxOut = await db.smsOutbox.count({ where: { personId: personOut.id } })
      check('هیچ ردیف صف برای شخص خارج از دامنه ساخته نشد', outboxOut === 0, String(outboxOut))
    })
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    await db.$disconnect()
    fs.rmSync(TMP, { recursive: true, force: true })
  }

  console.log(`\n== sms assertions: ${assertionsPassed} passed / ${assertionsFailed} failed ==`)
  console.log(`== sms sections: ${sectionsPassed} passed / ${sectionsFailed} failed ==`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
