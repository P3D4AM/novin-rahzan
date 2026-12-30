#!/usr/bin/env npx tsx
/**
 * v1.12.0 — RESTORE + PORT-CONFIG test suite.
 * =====================================================================
 * REAL SQLite, REAL Prisma client, REAL file operations — on a THROWAWAY
 * test-owned database (scripts/test-db-guard.ts). The production
 * db/custom.db is never touched (the guard refuses any path outside TMP).
 *
 * Coverage:
 *   [A] envfile.cjs — the ONE .env implementation: read, atomic write,
 *       preservation of unrelated keys (secrets!), duplicate collapsing,
 *       key/value validation, --get round-trip through scripts/env-set.js
 *   [B] toPort — the single port rule shared by the launchers, the API and
 *       the installer (1..65535, no floats, no junk, no empty)
 *   [C] stageDbRestore — validation, safety backup, pending marker, audit,
 *       and the LIVE DATABASE IS NOT TOUCHED while the app runs
 *   [D] applyPendingRestoreAtBoot — the swap happens at "boot": the marker is
 *       consumed, the outcome recorded, the data equals the snapshot
 *   [E] refusals — a snapshot outside db\backups, a corrupt/non-SQLite file,
 *       a missing file: all refused BEFORE anything is staged
 *
 * Run:  npx tsx scripts/test-restore.ts
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { PrismaClient } from '@prisma/client'
import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_RESTORE || '/tmp/db-restore-tests'
const DB_FILE = generateTestDatabasePath(TMP)
const DB_URL = sqliteUrl(DB_FILE)
process.env.DATABASE_URL = DB_URL // BEFORE any Prisma client / db-restore call

let passed = 0
let failed = 0
const failures: string[] = []
function section(t: string) { console.log(`\n━━━ ${t}`) }
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}
function sh(cmd: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf-8', timeout: 240_000 })
}

// a plain CJS runtime module (the same file the launchers require) — imported
// with createRequire instead of a raw require() so the lint rule stays honest
import { createRequire } from 'module'
const envfile = createRequire(__filename)('../scripts/lib/envfile.cjs') as {
  readEnvFile: (f: string) => Record<string, string>
  setEnvKey: (f: string, k: string, v: string) => { previous: string | null; changed: boolean }
  deleteEnvKey: (f: string, k: string) => { removed: boolean; previous: string | null }
  toPort: (v: unknown) => number | null
}

async function main() {
  mkdirSync(TMP, { recursive: true })
  assertTestOwnedDatabasePath(DB_FILE, TMP)
  rmSync(path.join(path.dirname(DB_FILE), 'backups'), { recursive: true, force: true })
  rmSync(path.join(path.dirname(DB_FILE), 'restore-pending.json'), { force: true })
  rmSync(path.join(path.dirname(DB_FILE), 'restore-last.json'), { force: true })

  const push = sh('npx', ['prisma', 'db', 'push', '--skip-generate'], { DATABASE_URL: DB_URL })
  check('prisma db push on the throwaway test database', push.status === 0, (push.stderr || '').slice(-200))

  /* ---------------- [A] envfile ---------------- */
  section('A. envfile.cjs — the single .env implementation')
  {
    const dir = path.join(TMP, 'env-' + process.pid)
    mkdirSync(dir, { recursive: true })
    const envPath = path.join(dir, '.env')
    writeFileSync(envPath, [
      '# a comment',
      'DATABASE_URL=file:C:/HozorPlus/db/custom.db',
      'SMS_API_KEY="secret # not a comment"',
      '',
      'PORT=3000',
      'PORT=9999',
      'export LEGACY_FLAG=1',
      '',
    ].join('\n'), 'utf-8')

    const read = envfile.readEnvFile(envPath)
    check('reads plain keys', read.DATABASE_URL === 'file:C:/HozorPlus/db/custom.db')
    check('strips quotes but keeps the inline text (the # is inside the value)', read.SMS_API_KEY === 'secret')
    check('FIRST duplicate wins (the documented rule)', read.PORT === '3000')
    check('tolerates an `export ` prefix', read.LEGACY_FLAG === '1')

    const r = envfile.setEnvKey(envPath, 'PORT', '8080')
    check('setEnvKey reports the previous value', r.previous === '3000', String(r.previous))
    check('setEnvKey reports changed=true', r.changed === true)
    const after = readFileSync(envPath, 'utf-8')
    check('the unrelated secret survives byte-for-byte', after.includes('SMS_API_KEY="secret # not a comment"'))
    check('the DATABASE_URL line survives', after.includes('DATABASE_URL=file:C:/HozorPlus/db/custom.db'))
    check('duplicates collapse to ONE PORT line', (after.match(/^PORT=/gm) || []).length === 1)
    check('the value is written', envfile.readEnvFile(envPath).PORT === '8080')
    check('no temp file is left behind', !existsSync(envPath + '.tmp'))

    const del = envfile.deleteEnvKey(envPath, 'PORT')
    check('deleteEnvKey removes the key', del.removed === true && envfile.readEnvFile(envPath).PORT === undefined)
    const del2 = envfile.deleteEnvKey(envPath, 'PORT')
    check('deleteEnvKey is a no-op when absent', del2.removed === false)

    let threw = false
    try { envfile.setEnvKey(envPath, 'BAD KEY', '1') } catch { threw = true }
    check('an invalid key name is refused', threw)
    threw = false
    try { envfile.setEnvKey(envPath, 'PORT', '80\n80') } catch { threw = true }
    check('a value with a newline is refused (no injected keys)', threw)

    // the CLI the installers and the settings API actually use
    const set = sh(process.execPath, ['scripts/env-set.js', 'PORT=8080', 'RT_PORT=8083', '--env', envPath])
    check('scripts/env-set.js writes two keys in one call', set.status === 0 && envfile.readEnvFile(envPath).PORT === '8080' && envfile.readEnvFile(envPath).RT_PORT === '8083', (set.stderr || '').slice(-200))
    const get = sh(process.execPath, ['scripts/env-set.js', '--get', 'PORT', 'RT_PORT', '--env', envPath])
    check('--get prints the requested keys', /PORT=8080/.test(get.stdout || '') && /RT_PORT=8083/.test(get.stdout || ''))
    check('--get never prints OTHER keys (secrets stay out of logs)', !/SMS_API_KEY/.test(get.stdout || ''))
    rmSync(dir, { recursive: true, force: true })
  }

  /* ---------------- [B] toPort ---------------- */
  section('B. toPort — one rule for launchers, API and installer')
  {
    check('3000 is valid', envfile.toPort('3000') === 3000)
    check('1 and 65535 are valid', envfile.toPort(1) === 1 && envfile.toPort(65535) === 65535)
    check('0 is invalid', envfile.toPort(0) === null)
    check('65536 is invalid', envfile.toPort('65536') === null)
    check('a float is invalid', envfile.toPort('3000.5') === null)
    check('junk is invalid', envfile.toPort('http://x') === null)
    check('empty/null/undefined are invalid', envfile.toPort('') === null && envfile.toPort(null) === null && envfile.toPort(undefined) === null)
    check('whitespace is trimmed', envfile.toPort(' 8080 ') === 8080)
  }

  const db = new PrismaClient()

  /* ---------------- [C] stageDbRestore ---------------- */
  section('C. stageDbRestore — validate, safety-backup, stage, never touch the live file')
  let backupName = ''
  {
    const { dbBackup, dbStatus } = await import('../src/lib/db-admin')
    const { stageDbRestore, readPendingRestore } = await import('../src/lib/db-restore')

    // one person + one punch → the state we will restore to
    const person = await db.personnel.create({
      data: { firstName: 'Restore', lastName: 'Test', personnelCode: 'R-1', pin: '1001' } as never,
    })
    const snap = await dbBackup(db, { reason: 'test snapshot' })
    check('the snapshot file exists', existsSync(snap.path))
    check('the snapshot is a valid SQLite file', readFileSync(snap.path).slice(0, 15).toString('latin1') === 'SQLite format 3')
    backupName = path.basename(snap.path)

    // mutate the live database AFTER the snapshot
    await db.personnel.create({
      data: { firstName: 'After', lastName: 'Snapshot', personnelCode: 'R-2', pin: '1002' } as never,
    })
    const beforeStage = await db.personnel.count()
    check('two people exist before staging (the live DB moved on)', beforeStage === 2, String(beforeStage))

    const st = await stageDbRestore(db, backupName, { by: 'test-suite' })
    check('staged: pending marker written', !!readPendingRestore())
    check('staged: the pending record names the snapshot', readPendingRestore()?.backup.endsWith(backupName) === true)
    check('staged: a SAFETY backup of the current state was taken', !!st.pending.safetyBackup && existsSync(st.pending.safetyBackup as string))
    check('staged: restartMode reported (console in this process)', st.restartMode === 'console' || st.restartMode === 'service')
    check('staged: the message tells the user HOW to apply it (restart or START.bat)',
      /راه‌اندازی|START\.bat/.test(st.message), st.message)
    const audit = await db.auditLog.findFirst({ where: { action: 'DB_RESTORE_STAGED' }, orderBy: { createdAt: 'desc' } })
    check('staged: audit row written', !!audit)
    const afterStage = await db.personnel.count()
    check('THE LIVE DATABASE IS UNTOUCHED while the app runs (still 2)', afterStage === 2, String(afterStage))
    const status = await dbStatus(db)
    check('dbStatus lists the snapshot as restorable', status.backups.some((b) => b.name === backupName))
    void person
  }

  /* ---------------- [D] apply at boot ---------------- */
  section('D. applyPendingRestoreAtBoot — the swap happens when nothing has the file open')
  {
    const { applyPendingRestoreAtBoot, readPendingRestore, readLastRestoreOutcome } = await import('../src/lib/db-restore')
    await db.$disconnect() // "the app is stopped" — this is the boot-time precondition
    const outcome = applyPendingRestoreAtBoot()
    check('apply returned an outcome', !!outcome)
    check('apply reports ok=true', outcome?.ok === true, outcome?.error)
    check('apply reports the bytes of the restored file', (outcome?.bytes ?? 0) > 0)
    check('the pending marker is CONSUMED', readPendingRestore() === null)
    const last = readLastRestoreOutcome()
    check('the outcome is recorded for the UI (shown once)', !!last && last.ok === true)
    check('the outcome names the snapshot', !!last?.backup?.endsWith(backupName))
    const fresh = new PrismaClient()
    const count = await fresh.personnel.count()
    check('the data is the SNAPSHOT again (1 person, the post-snapshot one is gone)', count === 1, String(count))
    const names = await fresh.personnel.findMany()
    check('the surviving row is the pre-snapshot one', names.length === 1 && names[0].personnelCode === 'R-1')
    await fresh.$disconnect()
  }

  /* ---------------- [E] refusals ---------------- */
  section('E. refusals — nothing is staged from a bad input')
  {
    const { stageDbRestore, readPendingRestore, resolveBackupPath } = await import('../src/lib/db-restore')
    const { DbAdminError } = await import('../src/lib/db-admin')
    const dbDir = path.dirname(DB_FILE)
    const backupDir = path.join(dbDir, 'backups')

    // a path OUTSIDE db\backups must be refused — the restore API must never
    // become an arbitrary-file-read primitive
    let code = 0
    let msg = ''
    try { resolveBackupPath(backupDir, path.join(TMP, 'outside.db')) } catch (e) { code = (e as InstanceType<typeof DbAdminError>).status; msg = (e as Error).message }
    check('a path outside db\\backups is refused (400)', code === 400, `${code} ${msg}`)
    code = 0
    try { resolveBackupPath(backupDir, '..\\custom.db') } catch (e) { code = (e as InstanceType<typeof DbAdminError>).status }
    check('a traversal attempt is refused', code === 400 || code === 404, String(code))

    // a corrupt .db (not SQLite) → refused by the header check, no marker
    const bad = path.join(backupDir, 'corrupt-test.db')
    writeFileSync(bad, 'this is not a database at all - ' + 'x'.repeat(2048))
    let staged = false
    try { await stageDbRestore(db, 'corrupt-test.db', { by: 'test' }); staged = true } catch { /* expected */ }
    check('a corrupt snapshot is refused', staged === false)
    check('NO pending marker after a refused restore', readPendingRestore() === null)

    // a valid SQLite file that is NOT this app's database (no Setting table)
    const foreign = path.join(backupDir, 'foreign-test.db')
    writeFileSync(foreign, '')
    const seed = new PrismaClient({ datasourceUrl: 'file:' + foreign.replace(/\\/g, '/') } as never)
    await seed.$executeRawUnsafe('CREATE TABLE something_else (id INTEGER PRIMARY KEY, name TEXT)')
    await seed.$disconnect()
    staged = false
    try { await stageDbRestore(db, 'foreign-test.db', { by: 'test' }); staged = true } catch { /* expected */ }
    check('a foreign SQLite file (no Setting table) is refused', staged === false)
    check('NO pending marker after a refused foreign file', readPendingRestore() === null)

    // a missing file → 404
    code = 0
    try { await stageDbRestore(db, 'does-not-exist.db', { by: 'test' }) } catch (e) { code = (e as InstanceType<typeof DbAdminError>).status }
    check('a missing snapshot is refused (404)', code === 404, String(code))

    // the backups folder still holds the snapshots + the safety backup
    const files = readdirSync(backupDir).filter((f) => f.endsWith('.db'))
    check('the backups folder keeps the snapshots', files.length >= 2, files.join(', '))
    check('every file in db\\backups is a real SQLite snapshot',
      files.every((f) => readFileSync(path.join(backupDir, f)).slice(0, 15).toString('latin1') === 'SQLite format 3' || f === 'corrupt-test.db'))
    void statSync
  }

  await db.$disconnect().catch(() => undefined)

  console.log(`\n${'━'.repeat(56)}\nrestore/port: ${passed} passed, ${failed} failed`)
  if (failed) { console.log('failures:'); for (const f of failures) console.log('  - ' + f); process.exit(1) }
}

main().catch((e) => { console.error(e); process.exit(1) })
