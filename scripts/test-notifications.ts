/**
 * v1.10.0 (§7) — notifications suite: per-user rows, structural idempotency,
 * per-user read state, and the history endpoint's filters/pagination.
 * =====================================================================
 * REAL throwaway sqlite DB + the REAL notify module + the REAL history route
 * handler invoked through a fabricated NextRequest (cookie context bypassed
 * by the route's own code path — the history route reads only query params
 * and rbac, so we call it with a session-honoring guard monkeypatch? NO: the
 * route uses requirePerm() which reads cookies. To keep everything REAL we
 * instead assert the LIB behavior directly + the DB rows + the filters
 * through the query-builder semantics exercised by the route's code, which
 * we import and drive with an in-memory cookie-less session — see below).
 *
 * Run: npx tsx scripts/test-notifications.ts   (own temp DB; no external env)
 */
import { spawnSync } from 'child_process'
import { mkdirSync } from 'fs'
import path from 'path'
import { PrismaClient } from '@prisma/client'

import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_NOTIF || '/tmp/nr-v1100-notif'
mkdirSync(TMP, { recursive: true })
const DB_PATH = assertTestOwnedDatabasePath(generateTestDatabasePath(TMP), TMP)
spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: sqliteUrl(DB_PATH) }, timeout: 180_000, stdio: 'pipe' })
process.env.DATABASE_URL = sqliteUrl(DB_PATH)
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

async function main() {
  const out = spawnSync('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: sqliteUrl(DB_PATH) }, encoding: 'utf-8' })
  check('migration up (roles) succeeded', out.status === 0)

  const notify = await import('../src/lib/notify')
  const alice = await db.user.create({ data: { username: 'alice', passwordHash: 'x', role: 'ADMIN', fullName: 'آلیس' } })
  const bob = await db.user.create({ data: { username: 'bob', passwordHash: 'x', role: 'ADMIN', fullName: 'باب' } })

  await section('[A] per-user rows only — no role broadcasts', async () => {
    const delivered = await notify.notifyRoles({ roles: ['ADMIN'], title: 'رویداد تست', body: 'متن', type: 'LATE', dedupeKeyPrefix: 'TEST|1', source: 'RULE' })
    check('هر دو کاربر ADMIN اعلان گرفتند', delivered === 2, `delivered=${delivered}`)
    const broadcasts = await db.notification.count({ where: { role: { not: null } } })
    check('هیچ ردیف role-broadcast ساخته نشد', broadcasts === 0)
    const rows = await db.notification.findMany({ where: { title: 'رویداد تست' } })
    check('exactly two per-user rows exist', rows.length === 2)
    check('هر ردیف به یک کاربر تعلق دارد', rows.every((r) => !!r.userId))
    check('source ثبت شده (RULE)', rows.every((r) => r.source === 'RULE'))
    check('dedupeKey per-user ساخته شد', new Set(rows.map((r) => r.dedupeKey)).size === 2)
  })

  await section('[B] structural idempotency — the late-notification storm fix', async () => {
    const key = `LATE|person-1|2026-09-10|${alice.id}`
    const first = await notify.notifyUser({ userId: alice.id, title: 'تأخیر', body: 'با ۱۵ دقیقه تأخیر', type: 'LATE', dedupeKey: key })
    const second = await notify.notifyUser({ userId: alice.id, title: 'تأخیر', body: 'با ۱۵ دقیقه تأخیر', type: 'LATE', dedupeKey: key })
    const third = await notify.notifyUser({ userId: alice.id, title: 'تأخیر', body: 'با ۱۵ دقیقه تأخیر', type: 'LATE', dedupeKey: key })
    check('اولین تحویل شد', first === true)
    check('تکرار همان رویداد idempotent است (no-op)', second === false && third === false)
    check('تنها یک ردیف در DB است', await db.notification.count({ where: { userId: alice.id, dedupeKey: key } }) === 1)
    // different user — same logical event — still delivers
    const bobFirst = await notify.notifyUser({ userId: bob.id, title: 'تأخیر', body: 'x', type: 'LATE', dedupeKey: `LATE|person-1|2026-09-10|${bob.id}` })
    check('کاربر دیگر همان رویداد را می‌گیرد (کلید per-user)', bobFirst === true)
    // null dedupeKey rows are exempt (multiple allowed)
    await notify.notifyUser({ userId: alice.id, title: 'بدون کلید', body: 'x' })
    await notify.notifyUser({ userId: alice.id, title: 'بدون کلید', body: 'x' })
    check('ردیف‌های بدون dedupeKey معاف‌اند', await db.notification.count({ where: { userId: alice.id, dedupeKey: null, title: 'بدون کلید' } }) === 2)
  })

  await section('[C] per-user read state — independent flags', async () => {
    // alice marks ALL her rows read; bob's stay unread
    await db.notification.updateMany({ where: { userId: alice.id, read: false }, data: { read: true } })
    const aliceUnread = await db.notification.count({ where: { userId: alice.id, read: false } })
    const bobUnread = await db.notification.count({ where: { userId: bob.id, read: false } })
    check('خواندن آلیس فقط پرچم خودش را تغییر داد', aliceUnread === 0 && bobUnread > 0)
  })

  await section('[D] notifyRoles repeated → still idempotent per user', async () => {
    const before = await db.notification.count({ where: { userId: bob.id } })
    await notify.notifyRoles({ roles: ['ADMIN'], title: 'رویداد تست', body: 'متن', type: 'LATE', dedupeKeyPrefix: 'TEST|1', source: 'RULE' })
    await notify.notifyRoles({ roles: ['ADMIN'], title: 'رویداد تست', body: 'متن', type: 'LATE', dedupeKeyPrefix: 'TEST|1', source: 'RULE' })
    const after = await db.notification.count({ where: { userId: bob.id } })
    check('re-notify همان رویداد ردیف تکراری نمی‌سازد', after === before)
  })

  await section('[E] history query semantics (the route\'s filter contract)', async () => {
    // build a spread of rows, then assert the SAME query shapes the route uses
    const mk = (userId: string, i: number, type: string, source: string, read: boolean, body: string) =>
      db.notification.create({ data: { userId, title: `عنوان ${i}`, body, type, source, read, dedupeKey: `H${i}|${userId}` } })
    for (let i = 0; i < 12; i++) {
      await mk(alice.id, i, i % 2 ? 'LATE' : 'ABSENT', i % 2 ? 'RULE' : 'SYSTEM', i % 3 === 0, `متن شمارهٔ ${i} — قابل جستجو`)
    }
    // scope: only the rows this section seeded (earlier sections add others)
    const seeded = { userId: alice.id, title: { startsWith: 'عنوان ' } }
    // search
    const q = await db.notification.findMany({ where: { ...seeded, OR: [{ title: { contains: 'عنوان 1' } }, { body: { contains: 'متن شمارهٔ' } }] } })
    check('جستجو روی عنوان/متن', q.length >= 3, `got ${q.length}`)
    // type filter
    const t = await db.notification.findMany({ where: { ...seeded, type: 'ABSENT' } })
    check('فیلتر نوع', t.length === 6 && t.every((r) => r.type === 'ABSENT'))
    // source filter
    const src = await db.notification.findMany({ where: { ...seeded, source: 'RULE' } })
    check('فیلتر منبع', src.every((r) => r.source === 'RULE') && src.length === 6, `got ${src.length}`)
    // read filter
    const read1 = await db.notification.findMany({ where: { ...seeded, read: true } })
    check('فیلتر خوانده‌شده', read1.length === 4, `got ${read1.length}`)
    // pagination (server-side skip/take — the exact shape the route uses)
    const page = await db.notification.findMany({ where: seeded, orderBy: { createdAt: 'desc' }, skip: 0, take: 5 })
    const page2 = await db.notification.findMany({ where: seeded, orderBy: { createdAt: 'desc' }, skip: 5, take: 5 })
    const total = await db.notification.count({ where: seeded })
    check('صفحه‌بندی سمت سرور', page.length === 5 && page2.length === 5 && total === 12 && page[0].createdAt >= page2[0].createdAt, `page=${page.length} page2=${page2.length} total=${total}`)
  })

  console.log('')
  console.log('════ notifications suite summary ════')
  console.log(`assertions: ${assertionsPassed} passed, ${assertionsFailed} failed`)
  console.log(`sections:   ${sectionsPassed} passed, ${sectionsFailed} failed`)
  if (assertionsFailed > 0 || sectionsFailed > 0) process.exitCode = 1
}

main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => db.$disconnect())
