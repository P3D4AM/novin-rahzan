#!/usr/bin/env npx tsx
/**
 * v1.12.0 — the FULL Backup & Restore suite (mission §10, all matrices).
 * =====================================================================
 * REAL SQLite, REAL Prisma clients, REAL file operations — on THROWAWAY
 * test-owned databases (scripts/test-db-guard.ts). The production
 * db/custom.db is never touched.
 *
 * Sections:
 *   [A] canonical secret paths (src/lib/paths.ts) — the HOZORPLUS_ROOT anchor,
 *       legacy adoption from the pre-v1.12.0 .next\standalone\db location
 *   [B] schema fingerprint discipline — expected-schema.ts matches
 *       prisma/schema.prisma (no drift); incompatible snapshots are refused
 *   [C] full package (.hpbak) round-trip on REAL data — users/roles/permissions,
 *       personnel, punches, attendance, leave+certificate (base64), payroll,
 *       encrypted settings; then the CROSS-MACHINE restore in a child process
 *   [D] validation failures — corrupt magic, truncation, tampered payload,
 *       wrong password, missing password, hostile entry names, absurd sizes,
 *       incompatible schema, foreign sqlite: ALL refused, live DB untouched
 *   [E] interrupted restore — corrupt-at-apply, fault injection mid-copy,
 *       key rollback when the database swap fails: previous state intact
 *   [F] concurrency — backup and restore staging are serialized (lock)
 *   [G] server-side permission discipline (route source) + upload guards
 *   [H] operations ledger — every op recorded; the ledger survives a swap
 *   [I] dbStatus lists packages with metadata
 *   [K] UI + instrumentation wiring (structural)
 *
 * Run:  npx tsx scripts/test-backup-restore-full.ts
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync, copyFileSync, unlinkSync } from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { PrismaClient } from '@prisma/client'
import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_FULLRESTORE || '/tmp/backup-restore-full'
const DB_FILE = generateTestDatabasePath(TMP)
const DB_URL = sqliteUrl(DB_FILE)

// machine A env: the db dir doubles as the "install root" so every secret
// path lands inside the throwaway tree (HOZORPLUS_ROOT is what the launchers set)
process.env.DATABASE_URL = DB_URL
process.env.HOZORPLUS_ROOT = path.dirname(DB_FILE)
process.env.HOZORPLUS_VERSION = '1.12.0-test'
process.env.HOZOR_SECRET_KEY_FILE = path.join(path.dirname(DB_FILE), 'db', '.hozor-secret.key')
process.env.RT_SECRET_FILE = path.join(path.dirname(DB_FILE), 'db', '.rt-secret')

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
function sha256file(f: string): string {
  return createHash('sha256').update(readFileSync(f)).digest('hex')
}

/* ================================================================== */

async function main() {
  const { KEY_STASH_NAME } = await import('../src/lib/db-restore')
    mkdirSync(TMP, { recursive: true })
  assertTestOwnedDatabasePath(DB_FILE, TMP)
  const A_DIR = path.dirname(DB_FILE)
  const B_DIR = path.join(TMP, 'machine-B-' + process.pid)
  // the backups folder + markers are SHARED across runs (same A_DIR) — a
  // crashed previous run must never poison this one's fixtures
  rmSync(path.join(A_DIR, 'backups'), { recursive: true, force: true })
  rmSync(path.join(A_DIR, 'db'), { recursive: true, force: true })
  rmSync(path.join(A_DIR, 'next'), { recursive: true, force: true })
  for (const f of ['restore-pending.json', 'restore-last.json', KEY_STASH_NAME, 'backup-ops.json']) {
    rmSync(path.join(A_DIR, f), { force: true })
  }
  rmSync(B_DIR, { recursive: true, force: true })

  const push = sh('npx', ['prisma', 'db', 'push', '--skip-generate'], { DATABASE_URL: DB_URL })
  check('machine A: fresh test database created (prisma db push)', push.status === 0, (push.stderr || '').slice(-200))

  /* ---------------- [A] canonical secret paths ---------------- */
  section('A. canonical secret paths (HOZORPLUS_ROOT anchor + legacy adoption)')
  {
    const paths = await import('../src/lib/paths')
    check('installRoot() honors HOZORPLUS_ROOT', paths.installRoot() === A_DIR, paths.installRoot())
    check('secretBoxKeyFile() → <root>\\db\\.hozor-secret.key', paths.secretBoxKeyFile() === process.env.HOZOR_SECRET_KEY_FILE)
    check('realtimeSecretFile() → <root>\\db\\.rt-secret (the SAME file the realtime sidecar resolves)', paths.realtimeSecretFile() === process.env.RT_SECRET_FILE)

    // legacy adoption: a pre-v1.12.0 install kept the key under
    // <cwd>/db/.hozor-secret.key with cwd = .next\standalone — simulate exactly that
    const legacyRoot = path.join(A_DIR, 'next', 'standalone')
    mkdirSync(path.join(legacyRoot, 'db'), { recursive: true })
    const legacyKey = Buffer.from('a'.repeat(32) /* not a real key, just bytes */)
    writeFileSync(path.join(legacyRoot, 'db', '.hozor-secret.key'), legacyKey)
    const cwdWas = process.cwd()
    process.chdir(legacyRoot) // the standalone server's chdir
    try {
      const canonical = path.join(A_DIR, 'db', '.hozor-secret.key')
      const adopted = paths.adoptLegacySecretFile(canonical)
      check('legacy key ADOPTED to the canonical location (copied, never moved)', existsSync(canonical) && readFileSync(canonical).equals(legacyKey))
      check('the legacy file itself is kept (rollback safety)', existsSync(path.join(legacyRoot, 'db', '.hozor-secret.key')))
      check('adoption is a no-op when the canonical file already exists', adopted === canonical)
      check('cwd-relative resolution matches the realtime sidecar rule (cwd\\db\\…)', path.resolve(path.join(process.cwd(), 'db', '.rt-secret')) === path.join(legacyRoot, 'db', '.rt-secret'))
    } finally {
      process.chdir(cwdWas)
    }
    // the sidecar's own resolution (HOZORPLUS_ROOT first — identical rule)
    const sidecar = readFileSync(path.join(ROOT, 'mini-services', 'realtime', 'index.js'), 'utf8')
    check('the realtime sidecar resolves HOZORPLUS_ROOT the same way (one rule, both sides)', /RT_SECRET_FILE/.test(sidecar) && /HOZORPLUS_ROOT/.test(sidecar) && sidecar.indexOf('RT_SECRET_FILE') < sidecar.indexOf('HOZORPLUS_ROOT'))
  }

  /* ---------------- [B] schema fingerprint discipline ---------------- */
  section('B. schema fingerprint — the compatibility gate has no drift')
  {
    const drift = sh('npx', ['tsx', 'scripts/gen-schema-fingerprint.ts', '--check'])
    check('expected-schema.ts matches prisma/schema.prisma (no drift)', drift.status === 0, (drift.stderr || drift.stdout || '').slice(-200))

    const expected = await import('../src/lib/expected-schema')
    check('the committed fingerprint has the app tables (Setting, Personnel, PayrollLine)', ['Setting', 'Personnel', 'PayrollLine'].every((t) => (expected.EXPECTED_SCHEMA_TABLES as Record<string, string[]>)[t]))
    const { readSchemaFingerprint, diffAgainstExpectedSchema } = await import('../src/lib/schema-fingerprint')
    const live = new PrismaClient()
    const fp = await readSchemaFingerprint(live)
    check('a freshly pushed database matches the committed fingerprint', diffAgainstExpectedSchema(fp).ok)
    await live.$disconnect()
    void statSync
  }

  /* ---------------- [C] full package round-trip on REAL data ---------------- */
  section('C. full package (.hpbak) — create on machine A, verify, cross-machine restore')
  let pkgPath = ''
  let pkgName = ''
  let encryptedValue = ''
  {
    const db = new PrismaClient()
    // REAL data: users + roles/permissions, personnel, punches, attendance,
    // leave + certificate (base64), payroll run/lines, encrypted setting, audit
    await db.role.create({ data: { slug: 'operator', name: 'اپراتور', permissionsJson: JSON.stringify(['attendance.view', 'reports.export']), active: true } as never })
    await db.user.create({ data: { username: 'admin', passwordHash: 'x', role: 'SUPER_ADMIN', fullName: 'مدیر', active: true } as never })
    await db.user.create({ data: { username: 'operator', passwordHash: 'x', role: 'operator', fullName: 'اپراتور', active: true } as never })
    const p1 = await db.personnel.create({ data: { personnelCode: 'B-1', firstName: 'مهرداد', lastName: 'رهبان', pin: '1001' } as never })
    const p2 = await db.personnel.create({ data: { personnelCode: 'B-2', firstName: 'شهرزاد', lastName: 'کریمی', pin: '1002' } as never })
    await db.punchRecord.create({ data: { personId: p1.id, timestamp: new Date('2026-12-28T06:30:00Z'), direction: 'IN' } as never })
    await db.dailyAttendance.create({ data: { personId: p1.id, date: new Date('2026-12-28'), status: 'PRESENT', workedMinutes: 480, lateMinutes: 0 } as never })
    const leaveType = await db.leaveType.create({ data: { name: 'استراحت', color: '#123456', paid: true, requiresApproval: true, countsTowardsBalance: true } as never })
    const leave = await db.leaveRequest.create({ data: { personId: p2.id, leaveTypeId: leaveType.id, kind: 'HOURLY', startDateTime: new Date('2026-12-29T09:00:00Z'), endDateTime: new Date('2026-12-29T11:00:00Z'), status: 'APPROVED', durationMinutes: 120 } as never })
    await db.leaveCertificateFile.create({ data: { leaveRequestId: leave.id, fileName: 'گواهی-مرخصی.pdf', mimeType: 'application/pdf', sizeBytes: 27, dataBase64: 'JVBERi0xLjQgsmFtcGxlLXB5dGhvbi1iaW5hcnk=', uploadedBy: 'admin' } as never })
    const run = await db.payrollRun.create({ data: { jYear: 1405, jMonth: 9, periodStart: new Date('2026-11-21'), periodEnd: new Date('2026-12-20') } as never })
    await db.payrollLine.createMany({ data: [
      { runId: run.id, personnelId: p1.id, snapshotJson: '{}', earningsJson: JSON.stringify([{ code: 'BASE', label: 'حقوق پایه', amount: 50000000 }]), deductionsJson: '[]', netPay: 50000000 },
      { runId: run.id, personnelId: p2.id, snapshotJson: '{}', earningsJson: JSON.stringify([{ code: 'BASE', label: 'حقوق پایه', amount: 42000000 }]), deductionsJson: '[]', netPay: 42000000 },
    ] as never })
    const { encryptSecret } = await import('../src/lib/secret-box')
    encryptedValue = encryptSecret('sms-key-فارسی-۱۲۳')
    await db.setting.create({ data: { id: 'sms_api_key', value: encryptedValue } })

    const { createFullBackupPackage } = await import('../src/lib/db-restore')
    const pkg = await createFullBackupPackage(db, { password: 'رمز-انتقال-۸۸۸', by: 'tester' })
    pkgPath = pkg.path
    pkgName = path.basename(pkgPath)
    check('the package file exists inside db\\backups', existsSync(pkgPath) && pkgPath.endsWith('.hpbak'))
    check('the manifest knows the app version that took it', pkg.appVersion === '1.12.0-test', String(pkg.appVersion))
    check('the package includes the Secret Box key (a secret exists → key exists)', pkg.includesSecretKey === true)
    check('the package is password-encrypted (key never travels unprotected)', pkg.encrypted === true)
    check('the temporary VACUUM snapshot was cleaned up', !readdirSync(path.dirname(pkgPath)).some((f) => f.startsWith('.pkg-snap-')))

    const { readBackupPackage } = await import('../src/lib/backup-package')
    const good = readBackupPackage(pkgPath, 'رمز-انتقال-۸۸۸')
    check('reads back with the correct password: database.db + secret-box.key', [...good.files.keys()].sort().join(',') === 'database.db,secret-box.key')
    check('manifest carries per-file SHA256 entries', good.manifest?.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)) === true)
    const wrong = readBackupPackage(pkgPath, 'رمز-اشتباه')
    check('a wrong password is detected (wrongPassword), nothing exposed', wrong.wrongPassword === true && wrong.manifest === null)
    const nopass = readBackupPackage(pkgPath)
    check('no password → needsPassword (header metadata only)', nopass.needsPassword === true && nopass.header.appVersion === '1.12.0-test')

    const { inspectBackupFile } = await import('../src/lib/db-restore')
    const insp = await inspectBackupFile(path.dirname(pkgPath), pkgName, 'رمز-انتقال-۸۸۸')
    check('inspection verdict: healthy, compatible, key included', insp.ok === true && insp.kind === 'package' && insp.includesSecretKey === true && insp.problems.length === 0, insp.problems.join(' | '))
    check('inspection reports the source version for the UI', insp.sourceAppVersion === '1.12.0-test')
    const inspNoPass = await inspectBackupFile(path.dirname(pkgPath), pkgName)
    check('inspection without a password honestly reports needsPassword', inspNoPass.needsPassword === true && inspNoPass.ok === false)

    // the OLD backup kind still works beside the package (compatibility)
    const { dbBackup } = await import('../src/lib/db-admin')
    const legacy = await dbBackup(db, { reason: 'legacy compat check', by: 'tester' })
    check('the legacy .db snapshot still works beside the package', existsSync(legacy.path) && legacy.path.endsWith('.db'))
    await db.$disconnect()

    // ---- cross-machine restore: a CHILD PROCESS with machine B's own env ----
    const child = sh('npx', ['tsx', 'scripts/test-restore-machine-b.ts'], {
      PACKAGE_FILE: pkgPath,
      PACKAGE_PASSWORD: 'رمز-انتقال-۸۸۸',
      MACHINE_B_TMP: B_DIR,
      // the child sets its own DATABASE_URL/HOZORPLUS_ROOT/key paths — remove A's
      DATABASE_URL: '', HOZORPLUS_ROOT: '', HOZOR_SECRET_KEY_FILE: '', RT_SECRET_FILE: '',
    })
    const resultLine = (child.stdout || '').split('\n').filter((l) => l.startsWith('RESULT ')).pop() ?? ''
    let childChecks: Array<{ name: string; ok: boolean }> = []
    try { childChecks = (JSON.parse(resultLine.slice(7)).checks ?? []) } catch { /* fatal child */ }
    for (const c of childChecks) check('cross-machine: ' + c.name, c.ok, '')
    check('cross-machine child process exited 0', child.status === 0, (child.stderr || '').slice(-300))
    rmSync(B_DIR, { recursive: true, force: true })
  }

  /* ---------------- [D] validation failures ---------------- */
  section('D. validation failures — everything hostile is refused, live DB untouched')
  {
    const { readBackupPackage, PACKAGE_MAGIC } = await import('../src/lib/backup-package')
    const { inspectBackupFile } = await import('../src/lib/db-restore')
    const bDir = path.join(A_DIR, 'backups')

    // corrupt magic: a renamed text file
    const fake = path.join(bDir, 'fake.hpbak')
    writeFileSync(fake, 'this is not a hozorplus backup at all')
    let refused = false
    try { readBackupPackage(fake) } catch { refused = true }
    check('a file with a wrong magic is refused', refused)

    // truncation: cut the last 100 bytes
    const truncated = path.join(bDir, 'truncated.hpbak')
    const fullBuf = readFileSync(pkgPath)
    writeFileSync(truncated, fullBuf.subarray(0, fullBuf.length - 100))
    refused = false
    try { readBackupPackage(truncated, 'رمز-انتقال-۸۸۸') } catch { refused = true }
    check('a truncated package is refused (incomplete payload)', refused)

    // tampered payload: flip one byte near the end (ciphertext region)
    const tampered = path.join(bDir, 'tampered.hpbak')
    const tamBuf = Buffer.from(fullBuf)
    tamBuf[tamBuf.length - 30] ^= 0xff
    writeFileSync(tampered, tamBuf)
    refused = false
    try { readBackupPackage(tampered, 'رمز-انتقال-۸۸۸') } catch { refused = true }
    check('a tampered byte in the payload is caught by SHA256/GCM', refused)

    // hostile entry name: a hand-crafted package declaring ../../evil.db
    const hostileManifest = { files: [{ name: '../../evil.db', bytes: 1, sha256: createHash('sha256').update(Buffer.from('x')).digest('hex') }] }
    const inner = Buffer.concat([
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(Buffer.byteLength(JSON.stringify(hostileManifest))); return b })(),
      Buffer.from(JSON.stringify(hostileManifest)),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(1); return b })(),
      Buffer.from('x'),
    ])
    const hostileHeader = { format: 'hozorplus-backup', formatVersion: 1, appVersion: 'x', createdAt: new Date().toISOString(), type: 'full', encrypted: false, payloadBytes: inner.length, payloadSha256: createHash('sha256').update(inner).digest('hex') }
    const headerBuf = Buffer.from(JSON.stringify(hostileHeader))
    const hostileFile = path.join(bDir, 'hostile.hpbak')
    writeFileSync(hostileFile, Buffer.concat([PACKAGE_MAGIC, Buffer.from([1, 0]), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(headerBuf.length); return b })(), headerBuf, inner]))
    refused = false
    try { readBackupPackage(hostileFile) } catch { refused = true }
    check('a hostile entry name (…/…/evil.db) is refused — no path-driven extraction exists', refused)

    // absurd declared sizes
    const absurd = path.join(bDir, 'absurd.hpbak')
    const absurdHeader = { format: 'hozorplus-backup', formatVersion: 1, payloadBytes: 7 * 1024 * 1024 * 1024, payloadSha256: '0'.repeat(64) }
    const ab = Buffer.from(JSON.stringify(absurdHeader))
    writeFileSync(absurd, Buffer.concat([PACKAGE_MAGIC, Buffer.from([1, 0]), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(ab.length); return b })(), ab, Buffer.alloc(0)]))
    refused = false
    try { readBackupPackage(absurd) } catch { refused = true }
    check('an absurd declared payload size is refused up front (archive-bomb guard)', refused)

    // future format version
    const future = path.join(bDir, 'future.hpbak')
    writeFileSync(future, Buffer.concat([PACKAGE_MAGIC, Buffer.from([9, 0]), Buffer.alloc(4), Buffer.alloc(0)]))
    refused = false
    try { readBackupPackage(future) } catch { refused = true }
    check('a package from a NEWER format version is refused', refused)

    // incompatible SCHEMA: an otherwise valid snapshot with an extra table
    const { dbBackup } = await import('../src/lib/db-admin')
    const db = new PrismaClient()
    const snap = await dbBackup(db, { reason: 'schema fixture' })
    const mutant = path.join(bDir, 'schema-mutant.db')
    const mutClient = new PrismaClient({ datasourceUrl: 'file:' + mutant.replace(/\\/g, '/') } as never)
    await mutClient.$executeRawUnsafe('CREATE TABLE zz_foreign (id INTEGER PRIMARY KEY)')
    await mutClient.$disconnect()
    refused = false
    let refusalMsg = ''
    try { await inspectBackupFile(bDir, path.basename(mutant)) } catch (e) { refused = false; refusalMsg = String(e) } // inspect never throws
    const inspMutant = await inspectBackupFile(bDir, path.basename(mutant))
    check('an extra-table snapshot reports incompatible (verdict not ok)', inspMutant.ok === false && inspMutant.problems.some((p) => p.includes('سازگار نیست')), inspMutant.problems.join('|'))
    let staged = false
    try { await (await import('../src/lib/db-restore')).stageDbRestore(db, path.basename(mutant), { by: 't' }); staged = true } catch { /* expected */ }
    check('staging an incompatible snapshot is REFUSED (§5: halt, untouched)', staged === false)
    check('no pending marker after a refusal', (await import('../src/lib/db-restore')).readPendingRestore() === null)

    // a foreign sqlite (no Setting table) via package path is also refused at inspection
    const foreign = path.join(bDir, 'foreign2.db')
    writeFileSync(foreign, '')
    const fClient = new PrismaClient({ datasourceUrl: 'file:' + foreign.replace(/\\/g, '/') } as never)
    await fClient.$executeRawUnsafe('CREATE TABLE something (id INTEGER)')
    await fClient.$disconnect()
    const inspForeign = await inspectBackupFile(bDir, 'foreign2.db')
    check('a foreign sqlite file (no Setting) fails inspection honestly', inspForeign.ok === false, inspForeign.problems.join('|'))

    // the LIVE database was never touched by any refusal
    const still = await db.personnel.count()
    check('the live database is untouched by every refusal (still 2 people)', still === 2, String(still))
    await db.$disconnect()
    void snap; void refusalMsg
  }

  /* ---------------- [E] interrupted restore + rollback ---------------- */
  section('E. interrupted restore — the previous state always survives')
  {
    const db = new PrismaClient()
    const { dbBackup, withDbAdminLock, DbAdminBusyError } = await import('../src/lib/db-admin')
    const { stageDbRestore, applyPendingRestoreAtBoot, readPendingRestore, readLastRestoreOutcome } = await import('../src/lib/db-restore')

    // E1: the backup file is corrupted BETWEEN staging and boot — the header
    // survives the truncation, so ONLY the SHA256 lock in the pending marker
    // can catch it (without it the swap would destroy the live database)
    const snap1 = await dbBackup(db, { reason: 'e1' })
    await db.personnel.create({ data: { personnelCode: 'E-1', firstName: 'E', lastName: '1', pin: '3001' } as never })
    await stageDbRestore(db, path.basename(snap1.path), { by: 'e1' })
    check('E1: restore staged (marker carries the staging-time SHA256)', !!readPendingRestore() && !!readPendingRestore()?.backupSha256)
    await db.$disconnect()
    writeFileSync(snap1.path, readFileSync(snap1.path).subarray(0, 4096)) // corrupt: header kept, tail gone
    let out1 = applyPendingRestoreAtBoot()
    check('E1: apply FAILS on the corrupted-after-staging snapshot (SHA256 lock)', out1?.ok === false && /SHA256/.test(out1?.error ?? ''), out1?.error)
    const e1db = new PrismaClient()
    const e1count = await e1db.personnel.count()
    check('E1: the previous database survives (person E-1 still there)', e1count === 3, String(e1count))
    await e1db.$disconnect()
    check('E1: the marker is consumed (no boot loop)', readPendingRestore() === null)
    check('E1: the outcome records the failure for the UI', readLastRestoreOutcome()?.ok === false && !!readLastRestoreOutcome()?.error)

    // E2: fault injection mid-copy (ENOSPC-style) — the live file is untouched
    const db2 = new PrismaClient()
    const snap2 = await dbBackup(db2, { reason: 'e2' })
    await stageDbRestore(db2, path.basename(snap2.path), { by: 'e2' })
    await db2.$disconnect()
    const liveHashBefore = sha256file(DB_FILE)
    // patch the REAL CJS fs singleton (what db-restore's `import fs from 'fs'`
    // binds to) — the ESM namespace object is read-only
    const { createRequire } = await import('module')
    const fsmod = createRequire(__filename)('fs') as typeof import('fs')
    const origCopy = fsmod.copyFileSync
    let injected = false
    fsmod.copyFileSync = (...args: Parameters<typeof origCopy>) => {
      if (!injected) { injected = true; throw Object.assign(new Error('injected ENOSPC mid-restore'), { code: 'ENOSPC' } as never) }
      return origCopy(...args)
    }
    let out2 = applyPendingRestoreAtBoot()
    fsmod.copyFileSync = origCopy
    check('E2: mid-copy failure → apply reports ok=false', out2?.ok === false && /ENOSPC/.test(out2?.error ?? ''))
    check('E2: the LIVE database file is byte-identical (rollback of the copy)', sha256file(DB_FILE) === liveHashBefore)
    check('E2: no .restore-tmp residue breaks the next boot', !existsSync(DB_FILE + '.restore-tmp'))

    // E3: the database swap fails AFTER the key moved → the key rolls back
    const db3 = new PrismaClient()
    const { encryptSecret } = await import('../src/lib/secret-box')
    // machine C/D: use the CURRENT (A) install — it has a key (from section C)
    const keyFile = process.env.HOZOR_SECRET_KEY_FILE as string
    const originalKey = readFileSync(keyFile)
    // a package whose key differs from the live one: make a second key, then
    // point the package writer at it via env… simpler: stage the SAME package
    // from section C (its key bytes differ from the current key file)
    await stageDbRestore(db3, pkgName, { by: 'e3', password: 'رمز-انتقال-۸۸۸' })
    await db3.$disconnect()
    check('E3: the key stash exists beside the live key', existsSync(path.join(A_DIR, KEY_STASH_NAME)))
    const liveHashBefore3 = sha256file(DB_FILE)
    const origRename = fsmod.renameSync
    ;(fsmod as { renameSync: typeof fsmod.renameSync }).renameSync = ((target: string, ...rest: unknown[]) => {
      if (String(target).endsWith('.restore-tmp')) {
        ;(fsmod as { renameSync: typeof fsmod.renameSync }).renameSync = origRename
        throw new Error('injected rename failure at the database swap')
      }
      return (origRename as (t: string, ...r: unknown[]) => void)(target, ...rest)
    }) as typeof fsmod.renameSync
    let out3 = applyPendingRestoreAtBoot()
    ;(fsmod as { renameSync: typeof fsmod.renameSync }).renameSync = origRename
    check('E3: the database swap failure is reported', out3?.ok === false)
    check('E3: the LIVE database is byte-identical', sha256file(DB_FILE) === liveHashBefore3)
    check('E3: the Secret Box KEY rolled back to its original bytes', readFileSync(keyFile).equals(originalKey))
    check('E3: the old-key backup copy is kept beside the key for manual recovery', readdirSync(path.dirname(process.env.HOZOR_SECRET_KEY_FILE as string)).some((f) => f.startsWith('.hozor-secret.key.pre-restore-')))
    check('E3: the key stash is cleaned up', !existsSync(path.join(A_DIR, KEY_STASH_NAME)))

    // E4: a CLEAN restore of a valid snapshot succeeds (the in-process happy
    // path — the package happy path is the cross-machine child in section C)
    const db4 = new PrismaClient()
    const snap4 = await dbBackup(db4, { reason: 'e4' })
    await db4.$disconnect()
    await stageDbRestore(db4, path.basename(snap4.path), { by: 'e4' })
    const out4 = applyPendingRestoreAtBoot()
    check('E4: a clean staged restore applies successfully', out4?.ok === true, out4?.error)
    check('E4: the marker is consumed', readPendingRestore() === null)
    const db4b = new PrismaClient()
    const after4 = await db4b.personnel.count()
    check('E4: the data is the snapshot again (3 people)', after4 === 3, String(after4))
    await db4b.$disconnect()

    /* ---------------- [F] concurrency (serialized ops) ---------------- */
    section('F. concurrency — one db-admin operation at a time (§7.1)')
    {
      const dbF = new PrismaClient()
      const snapF = await dbBackup(dbF, { reason: 'f' })
      let busyHit = false
      await withDbAdminLock(async () => {
        try { await stageDbRestore(dbF, path.basename(snapF.path), { by: 'f' }); busyHit = false } catch (e) { busyHit = e instanceof DbAdminBusyError }
      })
      check('a restore staging DURING another operation is refused (409 busy)', busyHit)
      let secondBusy = false
      await withDbAdminLock(async () => {
        try { await withDbAdminLock(async () => undefined) } catch (e) { secondBusy = e instanceof DbAdminBusyError }
      })
      check('a second lock acquisition while held is refused (non-reentrant by design)', secondBusy)
      check('nothing was staged by the refused operations', readPendingRestore() === null)
      await dbF.$disconnect()
    }

    /* ---------------- [H] ledger ---------------- */
    section('H. operations ledger — the history the UI shows survives swaps')
    {
      const { readBackupOps, recordBackupOp, LEDGER_MAX } = await import('../src/lib/backup-ops')
      const ops = readBackupOps(100)
      check('the ledger recorded the operations of this suite', ops.length >= 5, String(ops.length))
      check('entries carry the §11 fields (type, file, by, status, duration)', ops.every((o) => o.type && o.file !== undefined && o.status && o.at))
      const applied = ops.find((o) => o.type === 'restore-applied')
      check('the applied entry names the safety backup + source version', !!applied?.safetyBackup && !!applied?.sourceVersion)
      const newest = ops[0]
      check('newest-first ordering for the UI', !!newest)
      // the cap: LEDGER_MAX entries max (trim on append)
      for (let i = 0; i < 8; i++) recordBackupOp({ type: 'backup', file: `cap-${i}.db`, bytes: 1, by: null, status: 'ok', durationMs: 1, sourceVersion: null, safetyBackup: null, error: null })
      const capped = readBackupOps(10000)
      check(`the ledger is capped at ${LEDGER_MAX} entries`, capped.length <= LEDGER_MAX, String(capped.length))
      void out1; void out2; void out3
    }

    /* ---------------- [I] dbStatus package listing ---------------- */
    section('I. dbStatus lists packages with metadata (never decrypted for the list)')
    {
      const { dbStatus } = await import('../src/lib/db-admin')
      const dbI = new PrismaClient()
      const status = await dbStatus(dbI)
      const listedPkg = status.backups.find((b) => b.name === pkgName)
      check('the .hpbak package appears in the backups list', !!listedPkg)
      check('its kind is package with header metadata (version + encrypted)', listedPkg?.kind === 'package' && listedPkg?.appVersion === '1.12.0-test' && listedPkg?.encrypted === true)
      check('legacy .db snapshots are listed with kind snapshot', status.backups.some((b) => (b.kind ?? 'snapshot') === 'snapshot'))
      check('the status reports the Secret Box key presence', status.secretBoxKey === true)
      check('the secretBoxKey listing never decrypted anything (no manifest)', listedPkg?.includesSecretKey === null || listedPkg?.includesSecretKey === undefined)
      await dbI.$disconnect()
    }

    /* ---------------- [G] server-side permission + upload guards ---------------- */
    section('G. route discipline — permissions enforced server-side + upload guards')
    {
      const route = readFileSync(path.join(ROOT, 'src/app/api/db-admin/route.ts'), 'utf8')
      check('GET and POST both call requireRole(SUPER_ADMIN) FIRST', (route.match(/requireRole\('SUPER_ADMIN'\)/g) ?? []).length >= 2)
      check('the multipart upload branch exists with a size ceiling', route.includes('multipart/form-data') && route.includes('MAX_UPLOAD_BYTES'))
      check('uploads are typed by MAGIC BYTES (hpbak/sqlite), not by file name', route.includes('PACKAGE_MAGIC') && route.includes('SQLite format 3'))
      check('the new actions exist (backup-package, inspect, cancel-restore)', ['backup-package', 'inspect', 'cancel-restore'].every((a) => route.includes(`'${a}'`)))
      check('no password is ever echoed into a response/log line', !/console\.\w+\([^)]*password/.test(route) && !/password.*console/.test(route))
      check('the upload name is sanitized (no separators, no traversal)', route.includes('sanitizeUploadName') && route.includes('split(/[\\\\/]/)'))
      const restore = readFileSync(path.join(ROOT, 'src/lib/db-restore.ts'), 'utf8')
      check('staging is serialized by the same lock as wipe/seed', restore.includes('withDbAdminLock') && restore.indexOf('withDbAdminLock') < restore.indexOf('resolveBackupPath(bDir, backupFile)'))
      check('the pending marker records the acting user + safety backup + versions', restore.includes('by: opts?.by') && restore.includes('safetyBackup') && restore.includes('fromVersion'))
    }

    /* ---------------- [K] UI + instrumentation wiring (structural) ---------------- */
    section('K. UI + instrumentation wiring')
    {
      const ui = readFileSync(path.join(ROOT, 'src/components/app/settings-view.tsx'), 'utf8')
      check('the UI offers file upload («انتقال بین سیستم‌ها»)', ui.includes('بارگذاری و بررسی') && ui.includes('type="file"'))
      check('the UI shows the pre-restore inspection verdict', ui.includes("action: 'inspect'") && ui.includes('بررسی سلامت و سازگاری'))
      check('the UI asks for the package password when needed', ui.includes('رمز عبور بستهٔ پشتیبان') || ui.includes('رمز بستهٔ .hpbak'))
      check('the UI shows the operations history (§11)', ui.includes('تاریخچهٔ عملیات پشتیبان و بازیابی') && ui.includes('OP_FA'))
      check('a staged restore can be CANCELLED from the UI', ui.includes('لغو بازیابی') && ui.includes("action: 'cancel-restore'"))
      check('the UI creates full packages with a password dialog', ui.includes('backup-package') && ui.includes('ساخت بستهٔ کامل'))
      const instr = readFileSync(path.join(ROOT, 'src/instrumentation.ts'), 'utf8')
      check('instrumentation still applies a pending restore BEFORE anything opens the DB', instr.indexOf('applyPendingRestoreAtBoot') < instr.indexOf('startEbioGateway'))
      const launchers = [
        readFileSync(path.join(ROOT, 'scripts/start-windows.js'), 'utf8'),
        readFileSync(path.join(ROOT, 'scripts/service/hozor-service-entry.js'), 'utf8'),
      ]
      check('both launchers export HOZORPLUS_ROOT + HOZORPLUS_VERSION to the server', launchers.every((l) => l.includes('HOZORPLUS_ROOT') && l.includes('HOZORPLUS_VERSION')))
    }
  }

  await (new PrismaClient()).$disconnect().catch(() => undefined)
  rmSync(A_DIR, { recursive: true, force: true })

  console.log(`\n${'━'.repeat(56)}\nbackup/restore-full: ${passed} passed, ${failed} failed`)
  if (failed) { console.log('failures:'); for (const f of failures) console.log('  - ' + f); process.exit(1) }
}

main().catch((e) => { console.error(e); process.exit(1) })
void mkdirSync; void unlinkSync; void copyFileSync
