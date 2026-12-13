/**
 * v1.9.0 test suite — Persian calendar feature (REAL database, REAL sync engine).
 * ==================================================================================
 * Everything runs against a THROWAWAY test-owned SQLite database (test-db-guard)
 * with the REAL Prisma client, the REAL sync engine and the REAL attendance
 * engine. Only the NETWORK is substituted: global.fetch is mocked with fixture
 * payloads modelled BYTE-FOR-BYTE on the real Persian-Calendar.com API shapes
 * (verified live during the provider research — see docs/CALENDAR.md).
 *
 * Coverage:
 *   [A] migration up on the pre-v1.9.0 schema (pinned to 93a6089a = v1.8.1):
 *       new columns appear, existing rows survive with origin=MANUAL (the
 *       protection default), jYear backfilled, both new tables created,
 *       idempotent re-run, `prisma db push` parity.
 *   [B] provider parsing against the REAL provider module (fetch mocked):
 *       year-echo guard (silent current-year fallback → YEAR_MISMATCH),
 *       nested holidays shape, FLAT events shape, category normalization,
 *       invalid-date anomalies skipped (never coerced), lunar estimate kept.
 *   [C] sync #1: holidays + occasions stored with full provenance; sync log
 *       rows written (SUCCESS, contentHash, counts).
 *   [D] idempotency: re-running the same payload → 0 added/updated/removed,
 *       identical row counts (no duplicates).
 *   [E] manual-data protection: a manual Holiday row and a manual occasion
 *       survive every sync untouched (skippedManual counted).
 *   [F] source change detection: modified/added/removed provider days →
 *       correct diff counts, changed=true (contentHash differs), provider
 *       rows updated, manual rows still untouched.
 *   [G] fetch failure → FAILED log row, existing data untouched (offline
 *       resilience).
 *   [H] ENGINE REGRESSIONS (real recalcRange): official holiday → HOLIDAY
 *       for a default-shift person; EXPLICIT assignment on that holiday →
 *       the shift still computes (holiday ≠ «everyone off»); Friday → OFF
 *       with NO calendar dependency; adding occasions NEVER changes any
 *       DailyAttendance row (byte-identical); a provider sync that ADDS a
 *       holiday recalcs exactly that date to HOLIDAY.
 *   [I] calendarRange merged view: holidays + occasions + isFriday.
 *
 * v1.9.1 (the v1.9.0 audit fix) — PARTIAL-SYNC SAFETY:
 *   [J] a month whose fetch fails is COMPLETELY untouched: rows in failed
 *       months neither upserted nor deleted; status PARTIAL with the exact
 *       failedMonthNumbers; successful months still update; the log row is
 *       PARTIAL with no contentHash; MANUAL rows stay sacred.
 *   [K] recovery: a later FULL sync restores complete-replace semantics
 *       (stale rows in previously-failed months ARE cleaned then) and stays
 *       idempotent — no duplicates ever.
 *   [L] 12/12 month failures → FAILED status, last valid local data kept.
 *   [M] EMPTY-PAYLOAD GUARD: a holidays answer with zero events for a year
 *       that already has provider rows is a SOURCE ERROR (FAILED, nothing
 *       deleted); a genuinely new year with zero events syncs as SUCCESS.
 *   [N] out-of-month events inside a month's answer are rejected as
 *       anomalies (they would break the partial-sync guarantee).
 *
 * Run: npx tsx scripts/test-calendar.ts
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { generateTestDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = path.resolve(__dirname, '.test-calendar-tmp')
fs.mkdirSync(TMP, { recursive: true })

const MIG_URL = sqliteUrl(generateTestDatabasePath(TMP))
const DB_URL = sqliteUrl(generateTestDatabasePath(TMP))

function sh(cmd: string, args: string[], envExtra: Record<string, string>) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf-8',
      env: { ...process.env, ...envExtra },
      timeout: 180_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, stdout, stderr: '' }
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

let passed = 0
let failed = 0
const failures: string[] = []
function section(t: string) { console.log(`\n━━━ ${t}`) }
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

// ---------------------------------------------------------------------------
// fixtures — REAL Persian-Calendar.com response shapes (verified live)
// ---------------------------------------------------------------------------

interface Ev { slug: string; title: string; cat: string; holiday: boolean }
interface Day { m: number; d: number; est?: boolean; evs: Ev[] }

/** /api/holidays?year=N — nested shape (day.events[]) */
function holidaysPayload(year: number, days: Day[]) {
  return {
    year,
    data: days.map((x) => ({
      year_sh: year, month_sh: x.m, day_sh: x.d,
      date_gregorian: '2026-04-02', weekday_fa: 'شنبه', weekday_en: 'Saturday',
      estimate: x.est === true,
      events: x.evs.map((e) => ({ slug: e.slug, title_fa: e.title, title_en: 'x', category: e.cat, is_holiday: e.holiday })),
    })),
  }
}

/** /api/events?year=N&month_sh=M — FLAT shape (fields on the day object) */
function eventsPayload(year: number, month: number, days: Array<{ d: number; slug: string; title: string; cat: string; holiday?: boolean; est?: boolean }>) {
  return {
    year,
    data: days.map((x) => ({
      year_sh: year, month_sh: month, day_sh: x.d,
      date_gregorian: '2026-04-02',
      slug: x.slug, title_fa: x.title, title_en: 'x', category: x.cat,
      is_holiday: x.holiday === true, estimate: x.est === true,
    })),
  }
}

/** Jalali 1405 fixture days (real dates, cross-checked against the API) */
const HOLIDAYS_1405: Day[] = [
  // 1405/01/01 = Saturday 2026-03-21 — TWO events on one day (merged row)
  { m: 1, d: 1, evs: [{ slug: 'nowruz', title: 'نوروز - جشن آغاز سال نو', cat: 'national', holiday: true }, { slug: 'eid-al-fitr', title: 'عید سعید فطر', cat: 'religious', holiday: true }] },
  { m: 1, d: 12, evs: [{ slug: 'islamic-republic-day', title: 'روز جمهوری اسلامی ایران', cat: 'national', holiday: true }] },
  { m: 1, d: 13, evs: [{ slug: 'nature-day-sizdah-bedar', title: 'روز طبیعت (سیزده‌بدر)', cat: 'national', holiday: true }] },
  { m: 3, d: 14, evs: [{ slug: 'passing-of-imam-khomeini', title: 'رحلت امام خمینی (ره)', cat: 'national', holiday: true }, { slug: 'eid-al-ghadir', title: 'عید سعید غدیر خم', cat: 'religious', holiday: true }] },
  { m: 11, d: 22, evs: [{ slug: 'victory-of-the-islamic-revolution-22-bahman', title: 'پیروزی انقلاب اسلامی ایران (۲۲ بهمن)', cat: 'national', holiday: true }] },
  { m: 12, d: 19, est: true, evs: [{ slug: 'eid-al-fitr', title: 'عید سعید فطر', cat: 'religious', holiday: true }] },
]

const OCCASIONS_1405: Record<number, Array<{ d: number; slug: string; title: string; cat: string; holiday?: boolean }>> = {
  1: [
    { d: 2, slug: 'hostage-day', title: 'سالروز اشغال سفارت آمریکا', cat: 'national' },
    { d: 5, slug: 'teacher-day', title: 'روز معلم (شهادت استاد مطهری)', cat: 'national' },
    { d: 25, slug: 'world-health-day', title: 'روز جهانی بهداشت', cat: 'global' },
  ],
  3: [
    { d: 14, slug: 'eid-al-ghadir-occasion', title: 'عید سعید غدیر خم (مناسبت)', cat: 'religious', holiday: true }, // holiday events appear here too — must be filtered
    { d: 15, slug: 'uprising-15-khordad', title: 'قیام ۱۵ خرداد', cat: 'national' },
  ],
  7: [{ d: 8, slug: 'world-child-day', title: 'روز جهانی کودک', cat: 'global' }],
}

/** install a fetch mock that answers the provider's two endpoints */
function installFetchMock(handlers: Array<{ match: RegExp; body: () => unknown; status?: number }>) {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    for (const h of handlers) {
      if (h.match.test(url)) {
        if (h.status && h.status >= 400) {
          return new Response(JSON.stringify({ error: 'mock' }), { status: h.status })
        }
        return new Response(JSON.stringify(h.body()), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    throw new Error(`unexpected fetch in test: ${url}`)
  }) as typeof fetch
  return () => { globalThis.fetch = realFetch }
}

/** handlers covering ALL 12 months (empty arrays for months without fixtures)
 *  → the occasions status is a clean SUCCESS in the sync tests.
 *  `holidayDays` overrides the holidays payload (source-change tests). */
function fullHandlers(holidayDays: Day[] = HOLIDAYS_1405): Array<{ match: RegExp; body: () => unknown }> {
  const handlers: Array<{ match: RegExp; body: () => unknown }> = [
    { match: /\/api\/holidays\?year=1405$/, body: () => holidaysPayload(1405, holidayDays) },
  ]
  for (let m = 1; m <= 12; m++) {
    const days = OCCASIONS_1405[m] ?? []
    handlers.push({ match: new RegExp(`\\/api\\/events\\?year=1405&month_sh=${m}$`), body: () => eventsPayload(1405, m, days) })
  }
  return handlers
}

/** handlers with per-month overrides: failed months (HTTP 500) and/or custom payloads */
// (module scope — pure fixture builders, no db access)
function partialHandlers(opts: {
  failMonths?: number[]
  monthPayload?: Record<number, Array<{ d: number; slug: string; title: string; cat: string }>>
} = {}): Array<{ match: RegExp; body: () => unknown; status?: number }> {
  const handlers: Array<{ match: RegExp; body: () => unknown; status?: number }> = [
    { match: /\/api\/holidays\?year=1405$/, body: () => holidaysPayload(1405, HOLIDAYS_1405) },
  ]
  for (let m = 1; m <= 12; m++) {
    if (opts.failMonths?.includes(m)) {
      handlers.push({ match: new RegExp(`\\/api\\/events\\?year=1405&month_sh=${m}$`), body: () => ({}), status: 500 })
    } else {
      const days = opts.monthPayload?.[m] ?? (OCCASIONS_1405[m] ?? [])
      handlers.push({ match: new RegExp(`\\/api\\/events\\?year=1405&month_sh=${m}$`), body: () => eventsPayload(1405, m, days) })
    }
  }
  return handlers
}

// ---------------------------------------------------------------------------
async function main() {
  const MK = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d))

  // =====================================================================
  // [A] migration on the pre-v1.9.0 schema (pinned 93a6089a = v1.8.1)
  // =====================================================================
  await (async () => {
    section('A. مهاجرت v1.9.0 روی اسکیمای v1.8.1 (کامیت 93a6089a)')
    let old = sh('git', ['show', '93a6089a:prisma/schema.prisma'], {})
    let oldSrc = '93a6089a'
    if (old.status !== 0 || old.stdout.length <= 1000) {
      // Sandbox fallback: this working copy may carry a rewritten/truncated git
      // history where the pinned v1.8.1 commit object no longer exists. Any
      // pre-v1.9.0 schema with the original 5-column Holiday model is an
      // equivalent base for this purely-additive migration test. The LOCAL
      // v1.6.0 TAG is the stable such baseline (origin/develop itself advances
      // and now carries jYear — the guard below rejects it); in the real repo
      // the pinned commit resolves and is used.
      const tag = sh('git', ['show', 'v1.6.0:prisma/schema.prisma'], {})
      if (tag.status === 0 && tag.stdout.includes('model Holiday') && !tag.stdout.includes('jYear')) {
        old = tag
        oldSrc = 'v1.6.0 tag (pre-v1.9.0 fallback)'
      } else {
        const fallback = sh('git', ['show', 'origin/develop:prisma/schema.prisma'], {})
        if (fallback.status === 0 && fallback.stdout.includes('model Holiday') && !fallback.stdout.includes('jYear')) {
          old = fallback
          oldSrc = 'origin/develop (pre-v1.9.0 fallback)'
        } else {
          // FINAL fallback: the checked-in v1.6.0 fixture (works in shallow
          // CI clones with no historical git objects)
          const fixturePath = path.join(ROOT, 'scripts', 'test-fixtures', 'schema-v1.6.0.prisma')
          if (fs.existsSync(fixturePath)) {
            const content = fs.readFileSync(fixturePath, 'utf-8')
            if (content.includes('model Holiday') && !content.includes('jYear')) {
              old = { status: 0, stdout: content } as typeof old
              oldSrc = 'checked-in v1.6.0 fixture'
            }
          }
        }
      }
    }
    check(`اسکیمای قدیمی از گیت خوانده شد (${oldSrc})`, old.status === 0 && old.stdout.length > 1000)
    const OLD_SCHEMA = path.join(TMP, 'old-schema-v181.prisma')
    fs.writeFileSync(OLD_SCHEMA, old.stdout)
    const pushOld = sh('npx', ['prisma', 'db', 'push', '--schema', OLD_SCHEMA, '--skip-generate'], { DATABASE_URL: MIG_URL })
    check('دیتابیس v1.8.1 ساخته شد (db push)', pushOld.status === 0, (pushOld.stderr || '').slice(-200))

    // real pre-v1.9.0 holiday row (the OLD table: id/date/title/type/createdAt)
    const seed = sh('node', ['scripts/test-db-raw.mjs',
      `INSERT INTO "Holiday" ("id","date","title","type","createdAt") VALUES ('h-old','2026-03-21T00:00:00.000Z','تعطیل دستی قدیمی','OFFICIAL','2026-01-01T00:00:00.000Z')`,
    ], { DATABASE_URL: MIG_URL })
    check('ردیف تعطیلی قدیمی واقعی درج شد', seed.status === 0, (seed.stderr || '').slice(-200))

    const up = sh('node', ['scripts/migrate-v1.9.0-calendar.mjs', 'up'], { DATABASE_URL: MIG_URL })
    check('مهاجرت up با موفقیت اجرا شد', up.status === 0, (up.stderr || up.stdout || '').slice(-300))
    const up2 = sh('node', ['scripts/migrate-v1.9.0-calendar.mjs', 'up'], { DATABASE_URL: MIG_URL })
    check('مهاجرت idempotent است (اجرای دوم بدون تغییر)', up2.status === 0)
    // v1.10.0: the full chain a real v1.8.1 upgrade runs today (rbac tables,
    // notification idempotency index, etc.) — without it the convergence push
    // below would demand --accept-data-loss for the NEW unique index
    const up110 = sh('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { DATABASE_URL: MIG_URL, HOZOR_SECRET_KEY_FILE: MIG_URL.replace(/^file:/, '') + '.secretkey' })
    check('migrate v1.10.0 up exits 0 (full upgrade chain)', up110.status === 0, (up110.stderr || up110.stdout || '').slice(-300))

    const { PrismaClient } = await import('@prisma/client')
    const dbA = new PrismaClient({ datasources: { db: { url: MIG_URL } } })
    const cols = (await (dbA as unknown as { $queryRawUnsafe: (q: string) => Promise<Array<{ name: string }>> }).$queryRawUnsafe('PRAGMA table_info("Holiday")')).map((c) => c.name)
    for (const c of ['category', 'origin', 'source', 'sourceKey', 'estimate', 'fetchedAt', 'jYear', 'createdBy', 'editedAt']) {
      check(`ستون Holiday.${c} اضافه شد`, cols.includes(c))
    }
    const tables = (await (dbA as unknown as { $queryRawUnsafe: (q: string) => Promise<Array<{ name: string }>> }).$queryRawUnsafe(`SELECT name FROM sqlite_master WHERE type='table'`)).map((t) => t.name)
    check('جدول CalendarOccasion ساخته شد', tables.includes('CalendarOccasion'))
    check('جدول CalendarSyncLog ساخته شد', tables.includes('CalendarSyncLog'))
    const oldRow = await dbA.holiday.findUnique({ where: { id: 'h-old' } })
    check('ردیف قدیمی حفظ شد و origin=MANUAL گرفت (محافظت پیش‌فرض)', oldRow !== null && oldRow.origin === 'MANUAL' && oldRow.title === 'تعطیل دستی قدیمی')
    check('jYear ردیف قدیمی backfill شد (۱۴۰۵)', oldRow?.jYear === 1405)

    // prisma db push from the CURRENT schema converges (fresh-install path)
    const pushNow = sh('npx', ['prisma', 'db', 'push', '--skip-generate'], { DATABASE_URL: MIG_URL })
    check('db push با اسکیمای فعلی همگرا می‌شود (مسیر نصب تازه)', pushNow.status === 0, (pushNow.stderr || '').slice(-300))
    const oldRow2 = await dbA.holiday.findUnique({ where: { id: 'h-old' } })
    check('ردیف قدیمی پس از db push هم سر جایش است', oldRow2 !== null && oldRow2.title === 'تعطیل دستی قدیمی')
    await dbA.$disconnect()
  })()

  // =====================================================================
  // [B..I] engine database — the sync + engine against a FRESH schema
  // =====================================================================
  const push = sh('npx', ['prisma', 'db', 'push', '--skip-generate'], { DATABASE_URL: DB_URL })
  check('\n[B0] دیتابیس موتور با اسکیمای فعلی ساخته شد (db push)', push.status === 0, (push.stderr || '').slice(-300))

  process.env.DATABASE_URL = DB_URL // the shared client + engine read this
  const db = (await import('../src/lib/db')).db
  const { syncCalendar, jalaliYearRange, defaultSyncYears, currentJalaliYear } = await import('../src/lib/calendar/sync')
  const { calendarRange, calendarStatus } = await import('../src/lib/calendar/queries')
  const { persianCalendarProvider, ProviderUnavailableError } = await import('../src/lib/calendar/persian-calendar')
  const { tryJalaliToMarker, tehranInstant } = await import('../src/lib/time')
  const { recalcRange } = await import('../src/lib/attendance')

  /** byte-level snapshots (the "untouched" assertions compare these) */
  async function occSnapshot(): Promise<string[]> {
    const rows = await db.calendarOccasion.findMany({ orderBy: [{ date: 'asc' }, { sourceKey: 'asc' }] })
    return rows.map((r) => `${r.date.getTime()}|${r.origin}|${r.sourceKey ?? ''}|${r.title}`)
  }
  async function holSnapshot(): Promise<string[]> {
    const rows = await db.holiday.findMany({ orderBy: { date: 'asc' } })
    return rows.map((r) => `${r.date.getTime()}|${r.origin}|${r.type}|${r.title}`)
  }

  // =====================================================================
  // [B] provider parsing — REAL module, mocked network
  // =====================================================================
  await (async () => {
    section('B. تجزیهٔ Provider واقعی (شبکهٔ قلابی، ساختار واقعی API)')
    const restore = installFetchMock([
      { match: /\/api\/holidays\?year=1405$/, body: () => holidaysPayload(1405, HOLIDAYS_1405) },
      { match: /\/api\/events\?year=1405&month_sh=\d+$/, body: () => eventsPayload(1405, 1, []) },
    ])
    const payload = await persianCalendarProvider.fetchYear(1405)
    check('سال درخواستی برگردانده شد', payload.jYear === 1405)
    check('همهٔ رویدادهای تعطیلی دریافت شدند (۸ رویداد در ۶ روز)', payload.events.length === 8 && new Set(payload.events.map((e) => e.date.getTime())).size === 6, `n=${payload.events.length}`)
    const nowruz = payload.events.filter((e) => e.sourceKey === 'nowruz')
    check('رویدادهای چندگانهٔ یک روز جدا ذخیره می‌شوند (nowruz + eid-al-fitr)', nowruz.length === 1 && payload.events.some((e) => e.sourceKey === 'eid-al-fitr'))
    check('دسته‌بندی نرمال‌سازی شد (national→NATIONAL)', payload.events.every((e) => e.category === 'NATIONAL' || e.category === 'RELIGIOUS'))
    const fitr = payload.events.find((e) => e.sourceKey === 'eid-al-fitr' && e.date.getTime() === tryJalaliToMarker(1405, 12, 19)!.getTime())
    check('پرچم تخمینی قمری حفظ شد (estimate)', fitr !== undefined && fitr.estimate === true)
    restore()

    // year-echo guard: the API silently serves the CURRENT year for unknown years
    const restore2 = installFetchMock([
      { match: /\/api\/holidays\?year=1406$/, body: () => holidaysPayload(1405, HOLIDAYS_1405) }, // echoes 1405!
    ])
    let mismatch: unknown = null
    try { await persianCalendarProvider.fetchYear(1406) } catch (e) { mismatch = e }
    check('سالِ پژواک‌شدهٔ متفاوت = YEAR_MISMATCH (نه دادهٔ غلط)', mismatch instanceof ProviderUnavailableError && (mismatch as { code?: string }).code === 'YEAR_MISMATCH')
    restore2()

    // invalid jalali date in the payload → anomaly, skipped, never coerced
    const restore3 = installFetchMock([
      { match: /\/api\/holidays\?year=1405$/, body: () => holidaysPayload(1405, [{ m: 13, d: 1, evs: [{ slug: 'bad', title: 'ماه نامعتبر', cat: 'national', holiday: true }] }, ...HOLIDAYS_1405.slice(0, 1)]) },
    ])
    const payload2 = await persianCalendarProvider.fetchYear(1405)
    check('تاریخ نامعتبر تقویمی رد و ثبت شد (anomaly)، تاریخ معتبر ماند', payload2.events.length === 2 && payload2.anomalies.length >= 1, `n=${payload2.events.length}, anomalies=${payload2.anomalies.length}`)
    restore3()

    // flat events shape + holiday filtering
    const restore4 = installFetchMock([
      { match: /\/api\/events\?year=1405&month_sh=1$/, body: () => eventsPayload(1405, 1, OCCASIONS_1405[1]) },
    ])
    const month = await persianCalendarProvider.fetchMonthOccasions!(1405, 1)
    check('ساختار تخت events صحیح تجزیه شد (۳ مناسبت فروردین)', month !== null && month.events.length === 3)
    const restore5 = installFetchMock([
      { match: /\/api\/events\?year=1405&month_sh=3$/, body: () => eventsPayload(1405, 3, OCCASIONS_1405[3]) },
    ])
    const month3 = await persianCalendarProvider.fetchMonthOccasions!(1405, 3)
    check('رویداد تعطیلِ داخل events فیلتر شد (فقط مناسبت غیرتعطلی)', month3 !== null && month3.events.length === 1 && month3.events[0].sourceKey === 'uprising-15-khordad')
    restore5()
    restore4()
  })()

  // =====================================================================
  // [C] first sync
  // =====================================================================
  let firstSync: Awaited<ReturnType<typeof syncCalendar>>
  await (async () => {
    section('C. همگام‌سازی اول: ذخیره با منشأ کامل + لاگ')
    const restoreAll = installFetchMock(fullHandlers())
    firstSync = await syncCalendar({ years: [1405], trigger: 'MANUAL', triggeredBy: 'tester' })
    restoreAll()

    const r = firstSync[0]
    check('وضعیت تعطیلات: SUCCESS', r.holidays.status === 'SUCCESS')
    check('۶ روز تعطیلی اضافه شد (added=6)', r.holidays.added === 6, `added=${r.holidays.added}`)
    check('وضعیت مناسبت‌ها: SUCCESS', r.occasions.status === 'SUCCESS')
    check('۵ مناسبت اضافه شد (۴ غیرتعطلی + ۱ …)', r.occasions.added === 5, `added=${r.occasions.added}`)

    const h = await db.holiday.findMany()
    check('جدول Holiday: ۶ ردیف PROVIDER با منشأ کامل', h.length === 6 && h.every((x) => x.origin === 'PROVIDER' && x.source === 'persian-calendar-com' && x.fetchedAt !== null && x.jYear === 1405))
    const nowruzRow = h.find((x) => x.date.getTime() === tryJalaliToMarker(1405, 1, 1)!.getTime())
    check('عنوان روز دومناسبتی ادغام شد (نوروز، عید فطر)', nowruzRow !== undefined && nowruzRow.title.includes('نوروز') && nowruzRow.title.includes('فطر'), nowruzRow?.title)
    check('sourceKey چند رویدادی مرتب و پیوسته است', nowruzRow?.sourceKey === 'eid-al-fitr|nowruz')
    const ghadir = h.find((x) => x.date.getTime() === tryJalaliToMarker(1405, 3, 14)!.getTime())
    check('دستهٔ mixed دو رویدادی = null (نمایش عمومی)', ghadir?.category === null)

    const occ = await db.calendarOccasion.findMany()
    check('جدول CalendarOccasion: ۵ ردیف با دسته‌های نرمال‌شده', occ.length === 5)
    check('مناسبت بین‌المللی دستهٔ INTERNATIONAL گرفت', occ.some((o) => o.category === 'INTERNATIONAL' && o.title.includes('بهداشت')))

    const logs = await db.calendarSyncLog.findMany({ orderBy: { startedAt: 'asc' } })
    check('دو ردیف لاگ (HOLIDAYS و OCCASIONS) با SUCCESS و contentHash', logs.length === 2 && logs.every((l) => l.status === 'SUCCESS' && l.contentHash !== null))
    check('لاگ اول: changed=null (بدون سابقه)', logs[0].changed === null || logs[0].changed === false)
  })()

  // =====================================================================
  // [D] idempotency
  // =====================================================================
  await (async () => {
    section('D. Idempotency: اجرای دوم هیچ رکورد تکراری نمی‌سازد')
    const restore = installFetchMock(fullHandlers())
    const second = await syncCalendar({ years: [1405], trigger: 'MANUAL' })
    restore()
    const r = second[0]
    check('اجرای دوم: added=0, updated=0, removed=0', r.holidays.added === 0 && r.holidays.updated === 0 && r.holidays.removed === 0, JSON.stringify(r.holidays))
    check('اجرای دوم: changed=false (محتوا یکسان)', r.holidays.changed === false)
    check('تعداد ردیف‌های تعطیلی همان ۶ ماند', (await db.holiday.count()) === 6)
    check('تعداد مناسبت‌ها همان ۵ ماند', (await db.calendarOccasion.count()) === 5)
  })()

  // =====================================================================
  // [E] manual-data protection
  // =====================================================================
  await (async () => {
    section('E. حفاظت دادهٔ دستی: همگام‌سازی هرگز ردیف دستی را بازنویسی نمی‌کند')
    // a manual holiday ON a provider date + a fully manual holiday + a manual occasion
    const d1 = tryJalaliToMarker(1405, 1, 12)! // provider date
    await db.holiday.update({ where: { date: d1 }, data: { title: 'اصلاح دستی مدیر', origin: 'MANUAL', createdBy: 'admin', editedAt: new Date() } })
    const d2 = tryJalaliToMarker(1405, 2, 5)! // company holiday (manual, no provider row)
    await db.holiday.create({ data: { date: d2, title: 'تعطیلی سالگرد شرکت', type: 'COMPANY', origin: 'MANUAL', createdBy: 'admin', jYear: 1405 } })
    await db.calendarOccasion.create({ data: { date: tryJalaliToMarker(1405, 7, 8)!, jYear: 1405, title: 'روز دستی آزمایش', category: 'CULTURAL', origin: 'MANUAL', createdBy: 'admin' } })

    const restore = installFetchMock(fullHandlers())
    const third = await syncCalendar({ years: [1405], trigger: 'MANUAL' })
    restore()
    const r = third[0]
    check('ردیف دستیِ روی تاریخ منبع: skip و شمارش شد', r.holidays.skippedManual === 1, `skipped=${r.holidays.skippedManual}`)

    const manual1 = await db.holiday.findUnique({ where: { date: d1 } })
    check('اصلاح دستی مدیر دست نخورد', manual1?.title === 'اصلاح دستی مدیر' && manual1?.origin === 'MANUAL')
    const manual2 = await db.holiday.findUnique({ where: { date: d2 } })
    check('تعطیلی شرکتی دست نخورد', manual2?.title === 'تعطیلی سالگرد شرکت' && manual2?.type === 'COMPANY')
    const manualOcc = await db.calendarOccasion.findFirst({ where: { origin: 'MANUAL' } })
    check('مناسبت دستی دست نخورد', manualOcc?.title === 'روز دستی آزمایش')
  })()

  // =====================================================================
  // [F] source change detection
  // =====================================================================
  await (async () => {
    section('F. تغییر منبع: تشخیص و تفکیک added/updated/removed')
    // payload v2: eid-al-fitr 12/19 title changed; 1/13 removed; 8/28 (new day) added
    const H2 = HOLIDAYS_1405.filter((x) => !(x.m === 1 && x.d === 13))
    H2.find((x) => x.m === 12 && x.d === 19)!.evs = [{ slug: 'eid-al-fitr', title: 'عید سعید فطر (عنوان جدید منبع)', cat: 'religious', holiday: true }]
    H2.push({ m: 8, d: 28, evs: [{ slug: 'martyrdom-of-imam-reza-extra', title: 'شهادت امام رضا (ع)', cat: 'religious', holiday: true }] })

    const restore = installFetchMock(fullHandlers(H2))
    const fourth = await syncCalendar({ years: [1405], trigger: 'SCHEDULED' })
    restore()
    const r = fourth[0]
    check('تغییر منبع تشخیص داده شد (changed=true)', r.holidays.changed === true)
    check('روز حذف‌شده: removed=1', r.holidays.removed === 1, `removed=${r.holidays.removed}`)
    check('روز جدید: added=1', r.holidays.added === 1)
    check('عنوان تغییر یافته: updated=1', r.holidays.updated === 1)
    check('ردیف دستی همچنان skip شد', r.holidays.skippedManual === 1)

    const removed = await db.holiday.findUnique({ where: { date: tryJalaliToMarker(1405, 1, 13)! } })
    check('روز حذف‌شدهٔ منبع از دیتابیس هم حذف شد', removed === null)
    const added = await db.holiday.findUnique({ where: { date: tryJalaliToMarker(1405, 8, 28)! } })
    check('روز جدیدِ منبع ذخیره شد', added?.sourceKey === 'martyrdom-of-imam-reza-extra')
    const updated = await db.holiday.findUnique({ where: { date: tryJalaliToMarker(1405, 12, 19)! } })
    check('عنوان جدید منبع اعمال شد', updated?.title === 'عید سعید فطر (عنوان جدید منبع)')
    const manual2 = await db.holiday.findUnique({ where: { date: tryJalaliToMarker(1405, 2, 5)! } })
    check('تعطیلی شرکتی در تغییرات منبع هم دست نخورد', manual2?.title === 'تعطیلی سالگرد شرکت')
  })()

  // =====================================================================
  // [G] offline resilience
  // =====================================================================
  await (async () => {
    section('G. قطع منبع: خطا ثبت می‌شود، دادهٔ معتبر قبلی می‌ماند')
    const before = {
      holidays: await db.holiday.findMany(),
      occasions: await db.calendarOccasion.findMany(),
    }
    const restore = installFetchMock([{ match: /persian-calendar\.com/, body: () => ({}), status: 500 }])
    const fifth = await syncCalendar({ years: [1405], trigger: 'SCHEDULED' })
    restore()
    const r = fifth[0]
    check('وضعیت FAILED', r.holidays.status === 'FAILED')
    check('پیام خطا ثبت شد (HTTP 500)', (r.holidays.error ?? '').includes('500'))
    const after = {
      holidays: await db.holiday.findMany(),
      occasions: await db.calendarOccasion.findMany(),
    }
    check('همهٔ ردیف‌های تعطیلی قبلی سر جایشان هستند', after.holidays.length === before.holidays.length && after.holidays.every((h) => before.holidays.some((b) => b.id === h.id && b.title === h.title)))
    check('همهٔ مناسبت‌های قبلی سر جایشان هستند', after.occasions.length === before.occasions.length)
    const failLog = await db.calendarSyncLog.findFirst({ where: { kind: 'HOLIDAYS', status: 'FAILED' }, orderBy: { startedAt: 'desc' } })
    check('لاگ FAILED نوشته شد', failLog !== null && (failLog.error ?? '').includes('500'))
  })()

  // =====================================================================
  // [H] engine regressions (real recalcRange)
  // =====================================================================
  await (async () => {
    section('H. رگرسیون موتور حضور و غیاب (موتور واقعی)')
    // reset the calendar to the canonical fixture for deterministic engine tests
    const restore = installFetchMock(fullHandlers())
    await syncCalendar({ years: [1405], trigger: 'MANUAL' })
    restore()

    const dayShift = await db.shift.create({ data: { name: 'روزانه', lateGraceMin: 10, earlyGraceMin: 10, overtimeEligible: true } })
    await db.shiftSegment.create({ data: { shiftId: dayShift.id, order: 0, startMin: 8 * 60, endMin: 16 * 60, breakMin: 0 } })
    const person = await db.personnel.create({ data: { personnelCode: 'CAL-1', pin: '9191', firstName: 'کارمند', lastName: 'تقویم', defaultShiftId: dayShift.id } })

    const T = (y: number, m: number, d: number, h = 0, mi = 0) => tehranInstant(y, m, d, h, mi)
    // 1405/01/01 = Sat 2026-03-21 (official holiday); 1405/01/03 = Mon 23 (normal); 1405/01/14 = Fri 2026-04-03 (Friday)
    const dHoliday = tryJalaliToMarker(1405, 1, 1)!
    const dNormal = tryJalaliToMarker(1405, 1, 3)!
    const dFriday = tryJalaliToMarker(1405, 1, 14)!
    const dKhordad14 = tryJalaliToMarker(1405, 3, 14)!

    // punches on the normal day (for a present-day baseline)
    await db.punchRecord.create({ data: { personId: person.id, timestamp: T(2026, 3, 23, 8, 0), direction: 'IN', source: 'KIOSK' } })
    await db.punchRecord.create({ data: { personId: person.id, timestamp: T(2026, 3, 23, 16, 0), direction: 'OUT', source: 'KIOSK' } })

    await recalcRange([person.id], dHoliday, dFriday)
    const rowHoliday = await db.dailyAttendance.findUnique({ where: { personId_date: { personId: person.id, date: dHoliday } } })
    check('تعطیل رسمی → وضعیت HOLIDAY (برای شیفت پیش‌فرض)', rowHoliday?.status === 'HOLIDAY')
    const rowNormal = await db.dailyAttendance.findUnique({ where: { personId_date: { personId: person.id, date: dNormal } } })
    check('روز عادی → PRESENT با کارکرد ۴۸۰', rowNormal?.status === 'PRESENT' && rowNormal?.workedMinutes === 480)
    const rowFriday = await db.dailyAttendance.findUnique({ where: { personId_date: { personId: person.id, date: dFriday } } })
    check('جمعه بدون هیچ ردیف تقویمی → OFF (مستقل از مناسبت‌ها)', rowFriday?.status === 'OFF')

    // THE TASK RULE: an explicit assignment on the holiday still works
    await db.punchRecord.create({ data: { personId: person.id, timestamp: T(2026, 3, 21, 8, 0), direction: 'IN', source: 'KIOSK' } })
    await db.punchRecord.create({ data: { personId: person.id, timestamp: T(2026, 3, 21, 16, 0), direction: 'OUT', source: 'KIOSK' } })
    await db.shiftAssignment.create({ data: { personId: person.id, date: dHoliday, shiftId: dayShift.id } })
    await recalcRange([person.id], dHoliday, dHoliday)
    const rowHoliday2 = await db.dailyAttendance.findUnique({ where: { personId_date: { personId: person.id, date: dHoliday } } })
    check('تخصیص صریح شیفت در روز تعطیل → شیفت محاسبه می‌شود (تعطیل ≠ عدم نیاز به حضور)', rowHoliday2?.status === 'PRESENT' && rowHoliday2?.workedMinutes === 480)
    await db.shiftAssignment.deleteMany({ where: { personId: person.id, date: dHoliday } })
    await db.punchRecord.deleteMany({ where: { personId: person.id, timestamp: { gte: T(2026, 3, 21, 0, 0), lt: T(2026, 3, 22, 0, 0) } } })
    await recalcRange([person.id], dHoliday, dHoliday)

    // REGRESSION: adding occasions NEVER changes attendance math
    const before = await db.dailyAttendance.findMany({ where: { personId: person.id }, orderBy: { date: 'asc' } })
    for (const [m, days] of Object.entries(OCCASIONS_1405)) {
      for (const d of days) {
        await db.calendarOccasion.create({ data: { date: tryJalaliToMarker(1405, Number(m), d.d)!, jYear: 1405, title: `مناسبت تزریقی ${d.d}/${m}`, category: 'CULTURAL', origin: 'MANUAL' } })
      }
    }
    await recalcRange([person.id], dHoliday, dFriday)
    const afterRows = await db.dailyAttendance.findMany({ where: { personId: person.id }, orderBy: { date: 'asc' } })
    const identical = before.length === afterRows.length && before.every((b, i) =>
      b.date.getTime() === afterRows[i].date.getTime() && b.status === afterRows[i].status &&
      b.workedMinutes === afterRows[i].workedMinutes && b.lateMinutes === afterRows[i].lateMinutes &&
      b.earlyLeaveMinutes === afterRows[i].earlyLeaveMinutes && b.overtimeMinutes === afterRows[i].overtimeMinutes,
    )
    check('افزودن مناسبت‌ها هیچ تغییری در محاسبات ایجاد نکرد (بایت‌به‌بایت)', identical)

    // provider sync ADDS a new holiday → exactly that date flips to HOLIDAY
    // (1405/03/14 IS in the fixture already; remove it first, then re-sync)
    await db.holiday.delete({ where: { date: dKhordad14 } })
    await recalcRange([person.id], dKhordad14, dKhordad14)
    const rowBeforeFlip = await db.dailyAttendance.findUnique({ where: { personId_date: { personId: person.id, date: dKhordad14 } } })
    check('پیش از همگام‌سازی: ۱۴ خرداد تعطیل نیست (ABSENT)', rowBeforeFlip?.status === 'ABSENT', rowBeforeFlip?.status ?? 'null')
    const restore2 = installFetchMock(fullHandlers())
    const flip = await syncCalendar({ years: [1405], trigger: 'MANUAL' })
    restore2()
    check('همگام‌سازی روز جدید را افزود', flip[0].holidays.added >= 1)
    const rowAfterFlip = await db.dailyAttendance.findUnique({ where: { personId_date: { personId: person.id, date: dKhordad14 } } })
    check('پس از همگام‌سازی: همان روز به HOLIDAY بازمحاسبه شد (recalcChangedDates)', rowAfterFlip?.status === 'HOLIDAY', rowAfterFlip?.status ?? 'null')
  })()

  // =====================================================================
  // [I] merged calendar view
  // =====================================================================
  await (async () => {
    section('I. نمای ادغام تقویم (queries.calendarRange)')
    const from = tryJalaliToMarker(1405, 1, 1)!
    const to = tryJalaliToMarker(1405, 1, 14)!
    const days = await calendarRange(from, to)
    check('بازهٔ ۱۴ روزی برگشت (۱ تا ۱۴ فروردین)', days.length === 14)
    const day1 = days[0]
    check('۱ فروردین: تعطیل رسمی با عنوان ادغام‌شده', day1.holiday?.type === 'OFFICIAL' && day1.holiday.title.includes('نوروز'))
    check('۱ فروردین: شنبه است و جمعه نیست', day1.isFriday === false)
    const day14 = days[13]
    check('۱۴ فروردین: جمعه تشخیص داده شد (بدون ردیف تقویمی)', day14.isFriday === true && !day14.holiday)
    const day2 = days[1]
    check('۲ فروردین: مناسبت ملی (اشغال سفارت) دیده می‌شود', day2.occasions.some((o) => o.title.includes('سفارت')))
    const day5 = days[4]
    check('۵ فروردین: روز معلم دیده می‌شود', day5.occasions.some((o) => o.title.includes('معلم')))

    const status = await calendarStatus()
    check('status: سال ۱۴۰۵ با شمار تعطیلات/مناسبت‌ها', status.years.some((y) => y.jYear === 1405 && y.holidayCount >= 6 && y.occasionCount >= 5))
    check('status: منبع فعال persian-calendar-com', status.provider.id === 'persian-calendar-com')
    check('status: به‌روزرسانی دوره‌ای پیش‌فرض روشن است', status.autoRefresh === true)

    check('defaultSyncYears: سال جاری و بعد', defaultSyncYears().length === 2 && defaultSyncYears()[1] === defaultSyncYears()[0] + 1)
    check('currentJalaliYear: عددی معقول (۱۳۰۰..۱۵۰۰)', currentJalaliYear() >= 1300 && currentJalaliYear() <= 1500)
    const yr = jalaliYearRange(1405)
    check('jalaliYearRange(1405): از ۱ فروردین تا آخر اسفند', yr.start.getTime() === tryJalaliToMarker(1405, 1, 1)!.getTime() && yr.end.getTime() === tryJalaliToMarker(1406, 1, 1)!.getTime() - 86400000)
  })()

  // =====================================================================
  // [J] PARTIAL-SYNC SAFETY (v1.9.1 — the v1.9.0 audit fix, core scenario)
  // =====================================================================
  await (async () => {
    section('J. همگام‌سازی جزئی: ماهِ شکست‌خورده کاملاً دست‌نخورده می‌ماند (v1.9.1)')

    // controlled baseline: clean occasions, canonical full sync, then two
    // MANUAL rows — one inside the month that will FAIL (3), one inside a
    // month whose payload will CHANGE (1)
    await db.calendarOccasion.deleteMany({})
    const r0 = installFetchMock(fullHandlers())
    await syncCalendar({ years: [1405], trigger: 'MANUAL' })
    r0()
    await db.calendarOccasion.create({ data: { date: tryJalaliToMarker(1405, 3, 15)!, jYear: 1405, title: 'مناسبت دستی خرداد', category: 'CULTURAL', origin: 'MANUAL', createdBy: 'admin' } })
    await db.calendarOccasion.create({ data: { date: tryJalaliToMarker(1405, 1, 5)!, jYear: 1405, title: 'مناسبت دستی فروردین', category: 'CULTURAL', origin: 'MANUAL', createdBy: 'admin' } })
    check('پایهٔ آزمون: ۵ ردیف منبع + ۲ ردیف دستی', (await db.calendarOccasion.count()) === 7, `n=${await db.calendarOccasion.count()}`)

    // month 3 fails (HTTP 500); month 1's payload CHANGED (d2+د25 dropped, d10 added)
    const r1 = installFetchMock(partialHandlers({
      failMonths: [3],
      monthPayload: {
        1: [
          { d: 5, slug: 'teacher-day', title: 'روز معلم (شهادت استاد مطهری)', cat: 'national' },
          { d: 10, slug: 'new-occasion-farvardin', title: 'مناسبت جدید فروردین', cat: 'national' },
        ],
      },
    }))
    const partial = await syncCalendar({ years: [1405], trigger: 'SCHEDULED' })
    r1()
    const p = partial[0]

    check('وضعیت مناسبت‌ها: PARTIAL', p.occasions.status === 'PARTIAL')
    check('شمار ماه ناموفق: ۱', p.occasions.failedMonths === 1, `failedMonths=${p.occasions.failedMonths}`)
    check('شمارهٔ ماه ناموفق دقیقاً [۳] است', Array.isArray(p.occasions.failedMonthNumbers) && p.occasions.failedMonthNumbers.length === 1 && p.occasions.failedMonthNumbers[0] === 3, JSON.stringify(p.occasions.failedMonthNumbers))
    check('پیام خطا شمارهٔ ماه ناموفق را می‌گوید', (p.occasions.error ?? '').includes('3'))
    check('changed=false (پیلود جزئی هرگز هش نمی‌شود)', p.occasions.changed === false)

    // THE core guarantee: month 3 (failed) — its provider row survives
    // byte-identically, absent from the payload yet NOT deleted
    const m3prov = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 3, 15)!, origin: 'PROVIDER' } })
    check('ردیف منبعِ ماهِ شکست‌خورده دست‌نخورده ماند (حذف نشد)', m3prov?.sourceKey === 'uprising-15-khordad' && m3prov.title === 'قیام ۱۵ خرداد', `${m3prov?.sourceKey} | ${m3prov?.title}`)
    const m3man = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 3, 15)!, origin: 'MANUAL' } })
    check('ردیف دستیِ ماهِ شکست‌خورده هم دست‌نخورده ماند', m3man?.title === 'مناسبت دستی خرداد')

    // successful months still work: month 1's change applied (d2+d25 removed, d10 added)
    check('ماه موفق: مناسبت جدید اضافه شد (added=1)', p.occasions.added === 1, `added=${p.occasions.added}`)
    check('ماه موفق: ردیف‌های حذف‌شدهٔ منبع پاک شد (removed=2)', p.occasions.removed === 2, `removed=${p.occasions.removed}`)
    const d10 = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 1, 10)!, origin: 'PROVIDER' } })
    check('ردیف جدید ۱۰ فروردین ذخیره شد', d10?.sourceKey === 'new-occasion-farvardin')
    const d2 = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 1, 2)!, origin: 'PROVIDER' } })
    const d25 = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 1, 25)!, origin: 'PROVIDER' } })
    check('ردیف‌های ۲ و ۲۵ فروردین فقط در ماه موفق حذف شدند', d2 === null && d25 === null)
    const d1man = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 1, 5)!, origin: 'MANUAL' } })
    check('ردیف دستی داخل ماهِ موفق هم دست نخورد', d1man?.title === 'مناسبت دستی فروردین')

    // the sync log tells the truth: PARTIAL, no contentHash, month detail
    const plog = await db.calendarSyncLog.findFirst({ where: { kind: 'OCCASIONS', jYear: 1405 }, orderBy: { startedAt: 'desc' } })
    check('لاگ: PARTIAL بدون contentHash', plog?.status === 'PARTIAL' && plog.contentHash === null, `${plog?.status} hash=${plog?.contentHash}`)
    check('لاگ: errorCount=1 و جزئیات ماه ناموفق', plog?.errorCount === 1 && (plog.error ?? '').includes('ماه‌های ناموفق: 3'))

    // holidays are independent of the occasions failure
    check('تعطیلات مستقل از شکست مناسبت‌ها: SUCCESS', p.holidays.status === 'SUCCESS')
  })()

  // =====================================================================
  // [K] recovery: a later FULL sync restores complete-replace semantics
  // =====================================================================
  await (async () => {
    section('K. بازیابی: همگام‌سازی کامل بعدی، معناشناسی جایگزینی کامل را برمی‌گرداند')
    // full success, but month 3's payload no longer contains 3/15 (stale row)
    const r1 = installFetchMock(partialHandlers({
      monthPayload: { 3: [{ d: 20, slug: 'new-khordad-occasion', title: 'مناسبت جدید خرداد', cat: 'national' }] },
    }))
    const full = await syncCalendar({ years: [1405], trigger: 'SCHEDULED' })
    r1()
    const f = full[0]

    check('وضعیت مناسبت‌ها بعد از بازیابی: SUCCESS', f.occasions.status === 'SUCCESS')
    check('هیچ ماه ناموفقی نماند', f.occasions.failedMonths === 0 && f.occasions.failedMonthNumbers.length === 0)
    check('لاگ: contentHash بازگشت (SUCCESS کامل)', (await db.calendarSyncLog.findFirst({ where: { kind: 'OCCASIONS', jYear: 1405 }, orderBy: { startedAt: 'desc' } }))?.contentHash != null)

    // complete-replace semantics restored: the stale 3/15 provider row is
    // cleaned NOW (the month finally fetched fine), the new 3/20 stored
    const stale = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 3, 15)!, origin: 'PROVIDER' } })
    check('ردیف کهنهٔ ۱۵ خرداد در همگام‌سازی کامل حذف شد (جایگزینی کامل)', stale === null)
    const added = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 3, 20)!, origin: 'PROVIDER' } })
    check('مناسبت جدید ۲۰ خرداد ذخیره شد', added?.sourceKey === 'new-khordad-occasion')
    const m3man = await db.calendarOccasion.findFirst({ where: { date: tryJalaliToMarker(1405, 3, 15)!, origin: 'MANUAL' } })
    check('ردیف دستی ۱۵ خرداد همچنان محافظت‌شده است', m3man?.title === 'مناسبت دستی خرداد')

    // idempotent re-run of the SAME full payload: zero churn, no duplicates
    const countBefore = await db.calendarOccasion.count()
    const r2 = installFetchMock(partialHandlers({
      monthPayload: { 3: [{ d: 20, slug: 'new-khordad-occasion', title: 'مناسبت جدید خرداد', cat: 'national' }] },
    }))
    const again = await syncCalendar({ years: [1405], trigger: 'SCHEDULED' })
    r2()
    const a = again[0]
    check('اجرای دومِ همان پیلود: added=0/updated=0/removed=0', a.occasions.added === 0 && a.occasions.updated === 0 && a.occasions.removed === 0, JSON.stringify({ added: a.occasions.added, updated: a.occasions.updated, removed: a.occasions.removed }))
    check('تعداد ردیف‌ها ثابت ماند (بدون تکرار)', (await db.calendarOccasion.count()) === countBefore, `n=${await db.calendarOccasion.count()} قبل=${countBefore}`)
  })()

  // =====================================================================
  // [L] total month failure: FAILED status, everything kept
  // =====================================================================
  await (async () => {
    section('L. شکست هر ۱۲ ماه: FAILED و حفظ کامل آخرین دادهٔ معتبر')
    const before = await occSnapshot()
    const r1 = installFetchMock(partialHandlers({ failMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }))
    const dead = await syncCalendar({ years: [1405], trigger: 'SCHEDULED' })
    r1()
    const d = dead[0]

    check('وضعیت مناسبت‌ها: FAILED (۱۲/۱۲)', d.occasions.status === 'FAILED')
    check('پیام خطای آخرین ماه ثبت شد', (d.occasions.error ?? '').includes('500'))
    const after = await occSnapshot()
    check('همهٔ ردیف‌های مناسبت بایت‌به‌بایت سر جایشان هستند', JSON.stringify(before) === JSON.stringify(after), `${before.length} → ${after.length}`)
    check('تعطیلات همچنان SUCCESS (مستقل از مناسبت‌ها)', d.holidays.status === 'SUCCESS')
    const flog = await db.calendarSyncLog.findFirst({ where: { kind: 'OCCASIONS', jYear: 1405 }, orderBy: { startedAt: 'desc' } })
    check('لاگ: FAILED با errorCount=۱۲', flog?.status === 'FAILED' && flog?.errorCount === 12)
  })()

  // =====================================================================
  // [M] EMPTY-PAYLOAD GUARD (v1.9.1)
  // =====================================================================
  await (async () => {
    section('M. پاسخ خالی تعطیلات: خطای منبع است، نه «منبع همه را حذف کرد»')
    // the source echoes the right year but returns ZERO holiday events,
    // while this source already has provider rows for the year
    const before = await holSnapshot()
    const r1 = installFetchMock([
      { match: /\/api\/holidays\?year=1405$/, body: () => holidaysPayload(1405, []) },
      ...Array.from({ length: 12 }, (_, i) => ({
        match: new RegExp(`\\/api\\/events\\?year=1405&month_sh=${i + 1}$`),
        body: () => eventsPayload(1405, i + 1, []),
      })),
    ])
    const emptied = await syncCalendar({ years: [1405], trigger: 'SCHEDULED' })
    r1()
    const e = emptied[0]

    check('وضعیت تعطیلات: FAILED (نه SUCCESS با removed=N)', e.holidays.status === 'FAILED')
    check('پیام خطا صریحاً «پاسخ خالی» را توضیح می‌دهد', (e.holidays.error ?? '').includes('پاسخ خالی'))
    const after = await holSnapshot()
    check('هیچ ردیف تعطیلی حذف یا تغییر نکرد (داده محفوظ)', JSON.stringify(before) === JSON.stringify(after), `${before.length} → ${after.length}`)
    const elog = await db.calendarSyncLog.findFirst({ where: { kind: 'HOLIDAYS', jYear: 1405 }, orderBy: { startedAt: 'desc' } })
    check('لاگ: FAILED با پیام خطای منبع', elog?.status === 'FAILED' && (elog.error ?? '').includes('پاسخ خالی'))
    check('مناسبت‌ها به UNAVAILABLE رفتند (تعطیلات هسته است)', e.occasions.status === 'UNAVAILABLE')

    // the mirror case: a genuinely NEW year with zero events is legitimate
    // (nothing to protect) — it syncs as SUCCESS with zero rows
    const r2 = installFetchMock([
      { match: /\/api\/holidays\?year=1406$/, body: () => holidaysPayload(1406, []) },
      ...Array.from({ length: 12 }, (_, i) => ({
        match: new RegExp(`\\/api\\/events\\?year=1406&month_sh=${i + 1}$`),
        body: () => eventsPayload(1406, i + 1, []),
      })),
    ])
    const fresh = await syncCalendar({ years: [1406], trigger: 'SCHEDULED' })
    r2()
    check('سال جدیدِ بدون رویداد: SUCCESS با added=0 (نه خطا)', fresh[0].holidays.status === 'SUCCESS' && fresh[0].holidays.added === 0)
    check('مناسبت‌های سال جدید هم SUCCESS با صفر ردیف', fresh[0].occasions.status === 'SUCCESS' && fresh[0].occasions.added === 0)
  })()

  // =====================================================================
  // [N] out-of-month events are rejected (partial-sync guarantee, provider level)
  // =====================================================================
  await (async () => {
    section('N. رویداد خارج از ماهِ درخواستی رد می‌شود (تضمین همگام‌سازی جزئی)')
    // month 5's answer sneakily carries a month-6 day — if kept, a later
    // FAILED month-6 fetch would see its rows "already present from month 5"
    // and the untouched-months guarantee would be meaningless
    const r1 = installFetchMock([
      {
        match: /\/api\/events\?year=1405&month_sh=5$/,
        body: () => ({
          year: 1405,
          data: [
            { year_sh: 1405, month_sh: 5, day_sh: 3, date_gregorian: '2026-05-24', slug: 'valid-m5-day', title_fa: 'روز معتبر مرداد', title_en: 'x', category: 'national', is_holiday: false, estimate: false },
            { year_sh: 1405, month_sh: 6, day_sh: 1, date_gregorian: '2026-08-23', slug: 'sneaky-m6-day', title_fa: 'روز قاچاق شده شهریور', title_en: 'x', category: 'national', is_holiday: false, estimate: false },
          ],
        }),
      },
    ])
    const month5 = await persianCalendarProvider.fetchMonthOccasions!(1405, 5)
    r1()
    check('رویداد معتبر ماه ۵ نگه داشته شد', month5 !== null && month5.events.length === 1 && month5.events[0].sourceKey === 'valid-m5-day')
    check('رویداد ماه ۶ (قاچاقی) رد و به‌عنوان anomaly ثبت شد', month5 !== null && month5.anomalies.some((x) => x.includes('خارج از ماه')), JSON.stringify(month5?.anomalies))
    check('رویداد قاچاقی هیچ‌وقت به events راه نیافت', month5 !== null && !month5.events.some((ev) => ev.sourceKey === 'sneaky-m6-day'))
  })()

  // =====================================================================
  // [O] v1.9.2 — HTTP retry semantics (the v1.9.1 leftover fix):
  // 5xx is TRANSIENT → exactly ONE retry, then a clean HTTP_5xx error;
  // 4xx (and 429/403) are deterministic → NO retry (exactly one attempt).
  // The v1.9.0 comment promised this but the code folded 5xx into
  // ProviderUnavailableError and never retried it (comment/code mismatch).
  // =====================================================================
  await (async () => {
    section('O. بازنشانی HTTP (v1.9.2): ۵xx یک بار تلاش مجدد؛ ۴xx هرگز')
    const goodYear = () => holidaysPayload(1405, HOLIDAYS_1405)
    const expectedEvents = HOLIDAYS_1405.reduce((acc, d) => acc + d.evs.length, 0)

    // dynamic fetch mock: a scripted sequence of HTTP statuses; 'ok' answers
    // with the valid 1405 holidays payload. Returns () => calls-made.
    const dyn = (plan: Array<number | 'ok'>) => {
      let i = 0
      const real = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const step = plan[Math.min(i, plan.length - 1)]
        i++
        if (step === 'ok') return new Response(JSON.stringify(goodYear()), { status: 200, headers: { 'content-type': 'application/json' } })
        return new Response(JSON.stringify({ error: 'mock' }), { status: step as number })
      }) as typeof fetch
      return () => { globalThis.fetch = real; return i }
    }

    // O1: 500 → 200 (the transient server error heals on the retry)
    const seen1 = dyn([500, 'ok'])
    const ok = await persianCalendarProvider.fetchYear(1405)
    const count1 = seen1()
    check('O1: ۵xx گذرا — تلاش مجدد موفق (دادهٔ سال کامل برگشت)', ok.events.length === expectedEvents, `events=${ok.events.length}`)
    check('O1: دقیقاً ۲ فراخوانی شبکه (اولیه + یک بازنشانی، نه بیشتر)', count1 === 2, `calls=${count1}`)

    // O2: persistent 500 → exactly 2 attempts, then a clean HTTP_500 error
    const seen2 = dyn([500, 500, 500])
    let err2: unknown = null
    try { await persianCalendarProvider.fetchYear(1405) } catch (e) { err2 = e }
    const count2 = seen2()
    check('O2: ۵xx مداوم — پس از یک تلاش مجدد، خطای HTTP_500 صریح (نه NETWORK گمراه‌کننده)',
      err2 instanceof ProviderUnavailableError && (err2 as { code?: string }).code === 'HTTP_500', JSON.stringify({ code: (err2 as { code?: string })?.code }))
    check('O2: دقیقاً ۲ فراخوانی (بازنشانی محدود — نه بی‌نهایت)', count2 === 2, `calls=${count2}`)

    // O3: 503 then ok → same transient class
    const seen3 = dyn([503, 'ok'])
    const ok3 = await persianCalendarProvider.fetchYear(1405)
    check('O3: ۵۰۳ گذرا هم بازنشانی می‌شود', ok3.events.length === expectedEvents && seen3() === 2)

    // O4: 404 → NO retry (a deterministic answer), exactly 1 call
    const seen4 = dyn([404, 404, 404])
    let err4: unknown = null
    try { await persianCalendarProvider.fetchYear(1405) } catch (e) { err4 = e }
    check('O4: ۴xx تلاش مجدد نمی‌شود — خطای HTTP_404 بلافاصله',
      err4 instanceof ProviderUnavailableError && (err4 as { code?: string }).code === 'HTTP_404', JSON.stringify({ code: (err4 as { code?: string })?.code }))
    check('O4: دقیقاً ۱ فراخوانی شبکه', seen4() === 1, `calls=${seen4()}`)

    // O5: 400 → no retry either
    const seen5 = dyn([400, 400, 400])
    let err5: unknown = null
    try { await persianCalendarProvider.fetchYear(1405) } catch (e) { err5 = e }
    check('O5: ۴۰۰ هم بدون تلاش مجدد (یک فراخوانی)', err5 instanceof ProviderUnavailableError && (err5 as { code?: string }).code === 'HTTP_400' && seen5() === 1)

    // O6: 429 rate limit → no retry, the RATE_LIMITED code preserved
    const seen6 = dyn([429, 429, 429])
    let err6: unknown = null
    try { await persianCalendarProvider.fetchYear(1405) } catch (e) { err6 = e }
    check('O6: ۴۲۹ (محدودیت نرخ) بدون تلاش مجدد — کد RATE_LIMITED حفظ شده',
      err6 instanceof ProviderUnavailableError && (err6 as { code?: string }).code === 'RATE_LIMITED' && seen6() === 1)
  })()

  await db.$disconnect()
}

main()
  .then(() => {
    console.log('\n══════════════════════════════════════════')
    console.log(`مجموعهٔ calendar: ${passed} تایید شد، ${failed} شکست خورد`)
    if (failures.length) {
      console.log('شکست‌ها:')
      for (const f of failures) console.log('  ✘ ' + f)
    }
    console.log('══════════════════════════════════════════')
    process.exit(failed > 0 ? 1 : 0)
  })
  .catch((e) => {
    console.error('SUITE CRASHED:', e)
    process.exit(1)
  })
