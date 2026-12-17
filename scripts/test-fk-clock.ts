/**
 * v1.10.3 (§8) — the NP756+ device-clock suite (MOCK transport).
 * =====================================================================
 * Proves the §7.5 algorithm and its honest statuses through an injected
 * transport (no hardware): every branch of the state machine, the Tehran
 * reference semantics, and recordClockSync's persistence — plus the
 * migration's convergence. What this suite does NOT do: talk to a real
 * NP756+ (reported honestly as not-executed; the manual button and the
 * auto-sync flag stay OFF until that verification happens — §7.6).
 */
import { execFileSync } from 'child_process'
import { rmSync } from 'fs'

const DB = '/tmp/test-fk-clock.db'
// the app's db module reads DATABASE_URL at import time — set it BEFORE
// importing anything that pulls @/lib/db (recordClockSync uses it)
process.env.DATABASE_URL = `file:${DB}`

import { PrismaClient } from '@prisma/client'
import {
  syncDeviceClock,
  recordClockSync,
  isClockSyncDue,
  deviceWallClockToInstant,
  referenceWallClock,
  diffSec,
  CLOCK_SYNC_DEFAULT_THRESHOLD_SEC,
  type ClockTransport,
} from '../src/lib/fk-clock'

let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

/** deterministic reference clock: starts at T0, advances exactly 1s per call */
function fakeNow(t0: Date) {
  let t = t0.getTime()
  return () => new Date((t += 1000))
}

/** the TEHRAN wall-clock string of an instant (the device convention) */
function wall(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const w = referenceWallClock(d)
  return `${w.y}-${p(w.mo)}-${p(w.d)} ${p(w.h)}:${p(w.mi)}:${p(w.s)}`
}

function transportScript(steps: Array<() => Promise<{ ok: true; deviceTime: string } | { ok: false; error: string }>>): ClockTransport & { reads: number; sets: Array<{ y: number; mo: number; d: number; h: number; mi: number; s: number }> } {
  let i = 0
  const t: ClockTransport & { reads: number; sets: Array<Record<string, number>> } = {
    reads: 0,
    sets: [],
    async read() {
      t.reads++
      return steps[Math.min(i++, steps.length - 1)]()
    },
    async set(c) {
      t.sets.push(c as unknown as Record<string, number>)
      return { ok: true }
    },
  }
  return t as never
}

async function main() {
  const dev = { id: 'dev1', name: 'NP756+ آزمون', protocolFamily: 'FKATTEND' } as never

  // ---------- time helpers ----------
  console.log('— time helpers (Tehran wall-clock convention) —')
  const inst = deviceWallClockToInstant('2026-12-17 14:03:55')
  check('device wall clock parses', inst instanceof Date)
  check('junk wall clock rejected', deviceWallClockToInstant('not-a-time') === null)
  check('out-of-range wall clock rejected', deviceWallClockToInstant('1999-12-31 23:59:59') === null)
  // Tehran is UTC+3:30 — the SAME wall clock must map 3.5h ahead of the UTC instant
  const t0 = new Date('2026-12-17T10:33:55Z')
  const tehran = referenceWallClock(t0)
  check('reference wall clock is Tehran (14:03:55 when UTC is 10:33:55)', tehran.h === 14 && tehran.mi === 3 && tehran.s === 55)
  const rt = deviceWallClockToInstant('2026-12-17 14:03:55')!
  check('round-trip wall→instant→wall is identity', diffSec(rt, deviceWallClockToInstant(wall(rt))!) === 0)

  // ---------- §7.5 state machine (mock transport) ----------
  console.log('— NO_CHANGE: drift within threshold → NO write —')
  {
    // the reference advances exactly 1s per now() call (deterministic);
    // base = the instant whose TEHRAN wall clock is 14:00:00
    const now = fakeNow(new Date('2026-12-17T10:30:00Z')) // Tehran 14:00:00 (+3:30)
    const t = transportScript([async () => ({ ok: true, deviceTime: '2026-12-17 13:59:40' })]) // 20s behind Tehran
    const r = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'manual', nowFn: now, transport: t })
    check('status NO_CHANGE', r.status === 'NO_CHANGE', `status=${r.status} beforeDiff=${r.beforeDiffSec} err=${r.error}`)
    check('no write happened', t.sets.length === 0)
    check('only ONE read (no pointless re-read)', t.reads === 1)
    // the algorithm calls now() twice before the diff (outcome base + the
    // fresh reference) → the deterministic clock advanced 2s → drift −22s
    check('beforeDiffSec reported (−22 after the two now() calls)', r.beforeDiffSec === -22, String(r.beforeDiffSec))
    check('afterDeviceTime = the same reading', r.afterDeviceTime === '2026-12-17 13:59:40')
  }

  console.log('— SUCCESS: drift > threshold → write → verify —')
  {
    const now = fakeNow(new Date('2026-12-17T10:30:00Z')) // Tehran 14:00:00
    // device 5 minutes behind on the first read; after the set, exactly the written value
    let writtenWall: string | null = null
    const t: ClockTransport & { reads: number } = {
      reads: 0,
      async read() {
        ;(t as { reads: number }).reads++
        return (t as { reads: number }).reads === 1
          ? { ok: true, deviceTime: '2026-12-17 13:55:00' }
          : { ok: true, deviceTime: writtenWall! }
      },
      async set(c) {
        writtenWall = `${c.y}-${String(c.mo).padStart(2, '0')}-${String(c.d).padStart(2, '0')} ${String(c.h).padStart(2, '0')}:${String(c.mi).padStart(2, '0')}:${String(c.s).padStart(2, '0')}`
        return { ok: true }
      },
    }
    const r = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'manual', nowFn: now, transport: t })
    check('status SUCCESS', r.status === 'SUCCESS', `status=${r.status} afterDiff=${r.afterDiffSec} wrote=${r.wroteTime}`)
    check('a write happened', !!writtenWall)
    check('wrote the REFERENCE (Tehran) time', r.wroteTime === writtenWall && writtenWall!.startsWith('2026-12-17 14:0'), String(writtenWall))
    check('verification re-read happened', (t as { reads: number }).reads === 2)
    check('afterDiffSec within tolerance', Math.abs(r.afterDiffSec ?? 999) <= 25)
  }

  console.log('— FAILED branches —')
  {
    const now = fakeNow(new Date('2026-12-17T10:00:00Z'))
    const t = transportScript([async () => ({ ok: false, error: 'اتصال به دستگاه برقرار نشد' })])
    const r = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'auto', nowFn: now, transport: t })
    check('connect failure → FAILED with the error', r.status === 'FAILED' && r.error === 'اتصال به دستگاه برقرار نشد')
  }
  {
    const now = fakeNow(new Date('2026-12-17T10:00:00Z'))
    const t = transportScript([async () => ({ ok: true, deviceTime: 'garbage' })])
    const r = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'manual', nowFn: now, transport: t })
    check('unreadable clock → FAILED', r.status === 'FAILED')
  }
  {
    const now = fakeNow(new Date('2026-12-17T10:00:00Z'))
    const t: ClockTransport = {
      async read() { return { ok: true, deviceTime: '2026-12-17 13:55:00' } },
      async set() { return { ok: false, error: 'تنظیم ساعت دستگاه ناموفق بود' } },
    }
    const r = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'manual', nowFn: now, transport: t })
    check('write failure → FAILED (never SUCCESS)', r.status === 'FAILED')
  }

  console.log('— UNVERIFIED: write ok but read-back fails —')
  {
    const now = fakeNow(new Date('2026-12-17T10:00:00Z'))
    let first = true
    const t: ClockTransport = {
      async read() {
        if (first) { first = false; return { ok: true, deviceTime: '2026-12-17 13:55:00' } }
        return { ok: false, error: 'قطع ارتباط' }
      },
      async set() { return { ok: true } },
    }
    const r = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'manual', nowFn: now, transport: t })
    check('read-back failure after write → UNVERIFIED (not SUCCESS)', r.status === 'UNVERIFIED', r.status)
    check('wroteTime recorded for the audit', !!r.wroteTime)
  }
  {
    // write ok, read-back ok, but the device still disagrees → UNVERIFIED
    const now = fakeNow(new Date('2026-12-17T10:00:00Z'))
    let reads = 0
    const t: ClockTransport = {
      async read() { reads++; return reads === 1 ? { ok: true, deviceTime: '2026-12-17 13:55:00' } : { ok: true, deviceTime: '2026-12-17 13:56:00' } },
      async set() { return { ok: true } },
    }
    const r = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'manual', nowFn: now, transport: t })
    check('device still off after write → UNVERIFIED with the honest detail', r.status === 'UNVERIFIED' && (r.error ?? '').includes('تأیید مجدد'))
  }

  console.log('— trigger + defaults —')
  check('default threshold is the suggested 60s', CLOCK_SYNC_DEFAULT_THRESHOLD_SEC === 60)

  // ---------- persistence (recordClockSync) + due computation ----------
  console.log('— recordClockSync persistence + isClockSyncDue (real DB) —')
  rmSync(DB, { force: true })
  rmSync(`${DB}-journal`, { force: true })
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    env: { ...process.env, DATABASE_URL: `file:${DB}` }, stdio: 'pipe', timeout: 180_000,
  })
  const db = new PrismaClient({ datasources: { db: { url: `file:${DB}` } } })
  await db.device.create({ data: { id: 'dev1', name: 'NP756+ آزمون', type: 'NOVIN_NP', protocolFamily: 'FKATTEND' } })
  await db.user.create({ data: { id: 'u1', username: 'manager', passwordHash: 'x', role: 'ADMIN', fullName: 'مدیر' } })

  const now = fakeNow(new Date('2026-12-17T10:00:00Z'))
  const t: ClockTransport = {
    async read() { return { ok: true, deviceTime: '2026-12-17 13:55:00' } },
    async set() { return { ok: true } },
  }
  const outcome = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'manual', nowFn: now, transport: t })
  await recordClockSync(dev, outcome, { id: 'u1', username: 'manager' })

  const row = await db.device.findUnique({ where: { id: 'dev1' } })
  check('clockLastStatus persisted', row?.clockLastStatus === outcome.status)
  check('clockLastCheckAt persisted', !!row?.clockLastCheckAt)
  const audit = await db.auditLog.findFirst({ where: { action: 'DEVICE_CLOCK_SYNC_MANUAL' } })
  check('audit row written with the §7.7 fields', !!audit && JSON.parse(audit.details ?? '{}').deviceTimeBefore === '2026-12-17 13:55:00')
  check('audit carries the acting user', audit?.userId === 'u1')

  // failed/unverified keeps clockLastSyncAt NULL
  await db.device.update({ where: { id: 'dev1' }, data: { clockLastSyncAt: null, clockLastCheckAt: null } })
  const fnow = fakeNow(new Date('2026-12-17T10:00:00Z'))
  const ft: ClockTransport = {
    async read() { return { ok: false, error: 'قطع' } },
    async set() { return { ok: true } },
  }
  const fout = await syncDeviceClock(dev, { thresholdSec: 60, trigger: 'auto', nowFn: fnow, transport: ft })
  await recordClockSync(dev, fout, null)
  const row2 = await db.device.findUnique({ where: { id: 'dev1' } })
  check('FAILED keeps clockLastSyncAt NULL', row2?.clockLastSyncAt === null)
  check('FAILED records clockLastError', !!row2?.clockLastError)
  const audit2 = await db.auditLog.findFirst({ where: { action: 'DEVICE_CLOCK_SYNC_AUTO' } })
  check('auto trigger audited WITHOUT a user', !!audit2 && audit2.userId === null && JSON.parse(audit2.details ?? '{}').trigger === 'auto')

  // isClockSyncDue: FKATTEND + enabled + interval elapsed
  check('not due: auto flag OFF (§7.6 default)', !isClockSyncDue(row2 as never))
  await db.device.update({ where: { id: 'dev1' }, data: { clockSyncEnabled: true, clockLastCheckAt: new Date(Date.now() - 7 * 3600_000) } })
  const row3 = await db.device.findUnique({ where: { id: 'dev1' } })
  check('due: enabled + 7h since check (interval 6h)', isClockSyncDue(row3 as never))
  await db.device.update({ where: { id: 'dev1' }, data: { clockLastCheckAt: new Date(Date.now() - 3600_000) } })
  const row4 = await db.device.findUnique({ where: { id: 'dev1' } })
  check('not due: only 1h since check', !isClockSyncDue(row4 as never))
  await db.device.update({ where: { id: 'dev1' }, data: { protocolFamily: 'SBXPC' } })
  const row5 = await db.device.findUnique({ where: { id: 'dev1' } })
  check('never due for non-FKATTEND (ZKTeco out of scope)', !isClockSyncDue(row5 as never))

  // ---------- migration convergence ----------
  console.log('— migrate-v1.10.3 convergence (real upgrade shape) —')
  const mig = execFileSync('node', ['scripts/migrate-v1.10.3.mjs', 'up'], {
    env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 60_000, stdio: 'pipe',
  }).toString()
  check('migration run on the pushed schema is a clean no-op', mig.includes('added=0'))
  // fresh DB from a v1.9.x-era Device table → migration adds exactly the 7 columns
  rmSync(DB, { force: true })
  rmSync(`${DB}-journal`, { force: true })
  {
    // create the legacy table through Prisma itself (no sqlite3 CLI needed):
    // the migration's own columnsOf/tableExists helpers talk raw SQL, so a
    // raw CREATE via $queryRawUnsafe gives the same legacy shape.
    const legacy = new PrismaClient({ datasources: { db: { url: `file:${DB}` } } })
    await legacy.$executeRawUnsafe(`CREATE TABLE "Device" (
      "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL,
      "type" TEXT NOT NULL DEFAULT 'ZKTECO', "protocolFamily" TEXT NOT NULL DEFAULT 'SBXPC',
      "ipAddress" TEXT, "port" INTEGER NOT NULL DEFAULT 4370, "protocol" TEXT NOT NULL DEFAULT 'TCP',
      "location" TEXT, "serialNumber" TEXT, "password" INTEGER, "passwordEnc" TEXT,
      "connTimeoutMs" INTEGER NOT NULL DEFAULT 5000, "machineNumber" INTEGER NOT NULL DEFAULT 1,
      "sdkLicense" INTEGER NOT NULL DEFAULT 1261, "enabled" BOOLEAN NOT NULL DEFAULT true,
      "status" TEXT NOT NULL DEFAULT 'UNKNOWN', "lastSyncAt" DATETIME,
      "lastSyncCount" INTEGER NOT NULL DEFAULT 0, "lastLogAt" DATETIME, "rawCursorAt" DATETIME,
      "lastSyncError" TEXT, "syncIntervalMin" INTEGER NOT NULL DEFAULT 0,
      "rtEnabled" BOOLEAN NOT NULL DEFAULT false, "rtPollSec" INTEGER NOT NULL DEFAULT 30,
      "rtLastPollAt" DATETIME, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
    await legacy.$disconnect()
  }
  const mig2 = execFileSync('node', ['scripts/migrate-v1.10.3.mjs', 'up'], {
    env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 60_000,
  }).toString()
  check('legacy Device gains exactly the 7 clock columns', mig2.includes('added=7'), mig2.trim())
  check('migration is idempotent (re-run adds 0)', execFileSync('node', ['scripts/migrate-v1.10.3.mjs', 'up'], {
    env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 60_000,
  }).toString().includes('added=0'))

  await db.$disconnect()
  rmSync(DB, { force: true })

  console.log('─'.repeat(52))
  console.log(`fk-clock: ${passed} تایید شد، ${failed} شکست خورد`)
  console.log('— تست سخت‌افزاری واقعی NP756+ اجرا نشد (دستگاه در دسترس نیست): قابلیت خودکار طبق §7.6 خاموش می‌ماند و وضعیت سخت‌افزاری هرگز «موفق» اعلام نمی‌شود.')
  if (failed) { failures.forEach((f) => console.log('  ✘ ' + f)); process.exit(1) }
}

main().catch((e) => { console.error(e); process.exit(1) })
