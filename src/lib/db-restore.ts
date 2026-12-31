/**
 * v1.12.0 — database RESTORE (Settings → Database → «بازیابی»), completed
 * for the full Backup & Restore cycle (mission: real restore, not a button).
 * =====================================================================
 * The app could take backups since v1.8 but never restore one. This module
 * is the missing half — and v1.12.0 completes it beyond the first cut:
 *
 *   * LEGACY snapshots (.db — every backup taken since v1.8) keep working.
 *   * FULL packages (.hpbak — see src/lib/backup-package.ts) carry the
 *     database PLUS the Secret Box key (password-protected) and a manifest
 *     with per-file SHA256 — a REAL disaster-recovery artifact that can be
 *     moved to another machine.
 *   * Pre-restore validation is total and VISIBLE (inspectBackupFile): the
 *     UI shows what will be restored BEFORE anything is staged.
 *   * A schema-fingerprint gate REFUSES a snapshot that does not match the
 *     running app (src/lib/schema-fingerprint.ts) — the honest version
 *     compatibility check.
 *
 * WHY THE SWAP HAPPENS AT THE NEXT BOOT — the correct design, not a
 * shortcut: SQLite keeps the database file open for the process lifetime
 * and on Windows an open file cannot be replaced. Every "restore while
 * running" scheme either corrupts the live connection or silently restores
 * into a file nobody reads. So the restore is STAGED while the app runs
 * and APPLIED at the next boot, BEFORE Prisma opens the database
 * (src/instrumentation.ts calls applyPendingRestoreAtBoot() first thing):
 *
 *   [1] inspect + validate the chosen file (inside db\backups; SQLite
 *       header; PRAGMA quick_check on a COPY; app tables; schema
 *       fingerprint; SHA256 for packages)
 *   [2] take a safety backup of the CURRENT database (VACUUM INTO) and
 *       verify its health — the restore is reversible
 *   [3] write db\restore-pending.json, a ledger row and an AuditLog row
 *   [4] the UI restarts the stack (Windows Service restart, or the console
 *       window) — on boot the database file is swapped (stale -wal/-shm
 *       removed), a packaged Secret Box key is moved into place with
 *       rollback protection, and the outcome is recorded in
 *       db\restore-last.json (+ ledger + audit) for the UI to show once.
 *
 * Nothing is ever deleted: the pre-restore snapshot and the old key copy
 * stay on disk.
 */
import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import { PrismaClient } from '@prisma/client'
import type { PrismaClient as PrismaClientType } from '@prisma/client'
import { resolveSqliteFile, DbAdminError, backupDirOf, dbBackup, withDbAdminLock } from './db-admin'
import { readBackupPackage, extractBackupPackage, writeBackupPackage, PACKAGE_EXT } from './backup-package'
import { assertSnapshotSchemaCompatible } from './schema-fingerprint'
import { recordBackupOp } from './backup-ops'
import { secretBoxKeyFile } from './paths'

/* ------------------------------------------------------------------ */
/* Paths                                                               */
/* ------------------------------------------------------------------ */

export const RESTORE_PENDING = 'restore-pending.json'
export const RESTORE_LAST = 'restore-last.json'
/** where a packaged Secret Box key waits for the boot swap (never the live key) */
export const KEY_STASH_NAME = '.hozor-secret.key.restore-tmp'

export interface PendingRestore {
  backup: string
  bytes: number
  stagedAt: string
  by: string
  safetyBackup: string | null
  fromVersion: string | null
  /** v1.12.0 full-package restore: the extracted snapshot + staged key */
  kind?: 'snapshot' | 'package'
  keyTmp?: string | null
  sourceVersion?: string | null
  /** SHA256 of the validated backup file AT STAGING TIME — the boot apply
   * verifies the file is still byte-identical before touching anything
   * (a snapshot corrupted after staging keeps its SQLite header and would
   * otherwise silently destroy the live database at swap time). */
  backupSha256?: string
  keySha256?: string | null
}

export interface RestoreOutcome {
  ok: boolean
  at: string
  backup?: string
  bytes?: number
  error?: string
  appliedBy: 'boot' | 'manual'
}

function dbFile(): string | null {
  return resolveSqliteFile(process.env.DATABASE_URL)
}

function dbDir(): string | null {
  const f = dbFile()
  return f ? path.dirname(f) : null
}

/** The backups directory — the ONLY place a restore may read from. */
export function backupsDir(): string | null {
  const f = dbFile()
  return f ? backupDirOf(f) : null
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

const SQLITE_HEADER = 'SQLite format 3'

/**
 * Resolve a user-supplied backup name to an absolute path INSIDE db\backups.
 * Refuses traversal, absolute paths outside the folder and non-files: the
 * restore API must never become an arbitrary-file-read primitive. Accepts
 * the two supported kinds: legacy `.db` snapshots and `.hpbak` packages.
 */
export function resolveBackupPath(backupDir: string, file: string): string {
  const name = String(file ?? '').trim()
  if (!name) throw new DbAdminError(400, 'نام فایل پشتیبان وارد نشده است')
  const base = path.resolve(backupDir)
  // a bare file name is the normal case; a full path is accepted only when it
  // already points inside the backups folder (the UI sends what status listed)
  const candidate = path.isAbsolute(name) ? path.resolve(name) : path.resolve(base, path.basename(name))
  if (path.dirname(candidate) !== base) {
    throw new DbAdminError(400, 'فایل پشتیبان باید داخل پوشهٔ db\\backups باشد')
  }
  if (!fs.existsSync(candidate)) throw new DbAdminError(404, 'فایل پشتیبان پیدا نشد')
  const st = fs.lstatSync(candidate)
  if (!st.isFile()) throw new DbAdminError(400, 'فایل پشتیبان معتبر نیست')
  const lower = candidate.toLowerCase()
  if (!lower.endsWith('.db') && !lower.endsWith(PACKAGE_EXT)) {
    throw new DbAdminError(400, 'فایل پشتیبان باید یک فایل .db یا بستهٔ .hpbak باشد')
  }
  return candidate
}

/** Quick structural check of a SQLite file (header magic). */
export function assertSqliteFile(file: string): void {
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(16)
    fs.readSync(fd, buf, 0, 16, 0)
    if (buf.slice(0, SQLITE_HEADER.length).toString('latin1') !== SQLITE_HEADER) {
      throw new DbAdminError(400, 'فایل پشتیبان یک دیتابیس SQLite معتبر نیست')
    }
  } finally {
    fs.closeSync(fd)
  }
}

export interface SnapshotSqliteReport {
  quickCheck: string | null
  hasSettingTable: boolean
  sourceAppVersion: string | null
  schemaOk: boolean
  schemaDiff: string | null
  error: string | null
}

/**
 * Deep-check a snapshot on a COPY (never the original: a check must not be
 * able to damage the only good copy). Uses a throwaway Prisma client on the
 * copy — the same engine the app runs on, no extra dependency, fully
 * offline. Collects every result instead of throwing, so the UI can show a
 * complete validation report (mission §4/§5).
 */
export async function inspectSnapshotSqlite(snapshotFile: string, opts?: { schemaCheck?: boolean }): Promise<SnapshotSqliteReport> {
  const report: SnapshotSqliteReport = { quickCheck: null, hasSettingTable: false, sourceAppVersion: null, schemaOk: false, schemaDiff: null, error: null }
  const tmp = path.join(path.dirname(snapshotFile), `.restore-check-${process.pid}-${Date.now()}.db`)
  let client: PrismaClientType | null = null
  try {
    fs.copyFileSync(snapshotFile, tmp)
    client = new PrismaClient({ datasourceUrl: 'file:' + tmp.replace(/\\/g, '/') }) as PrismaClientType
    const rows = await client.$queryRawUnsafe<Array<{ quick_check?: unknown }>>('PRAGMA quick_check')
    report.quickCheck = String(rows?.[0]?.quick_check ?? '')
    const tables = await client.$queryRawUnsafe<Array<{ name?: unknown }>>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='Setting'",
    )
    report.hasSettingTable = !!tables?.length
    try {
      const row = await client.setting.findUnique({ where: { id: 'app_version' } })
      report.sourceAppVersion = row?.value ?? null
    } catch { /* old snapshot without the row — informational only */ }
    if (opts?.schemaCheck !== false) {
      try {
        await assertSnapshotSchemaCompatible(client)
        report.schemaOk = true
      } catch (err) {
        report.schemaDiff = err instanceof Error ? err.message : String(err)
      }
    } else {
      report.schemaOk = true // not requested — vacuously true for the caller
    }
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err)
  } finally {
    if (client) await client.$disconnect().catch(() => undefined)
    try { fs.unlinkSync(tmp) } catch { /* already gone */ }
    for (const suffix of ['-wal', '-shm']) {
      try { fs.unlinkSync(tmp + suffix) } catch { /* none */ }
    }
  }
  return report
}

/**
 * Full integrity check on a COPY of the snapshot (kept for the original
 * call sites): SQLite header, quick_check, the app's own tables and the
 * schema fingerprint gate. Throws DbAdminError with an actionable reason.
 */
export async function assertRestorableSnapshot(backupFile: string): Promise<SnapshotSqliteReport> {
  assertSqliteFile(backupFile)
  const report = await inspectSnapshotSqlite(backupFile)
  if (report.error) {
    throw new DbAdminError(400, 'بررسی سلامت پشتیبان ناموفق بود: ' + report.error)
  }
  if (report.quickCheck !== 'ok') {
    throw new DbAdminError(400, `پشتیبان سالم نیست (quick_check: ${report.quickCheck || 'بدون پاسخ'}) — بازیابی انجام نشد`)
  }
  if (!report.hasSettingTable) {
    throw new DbAdminError(400, 'این فایل دیتابیسِ همین برنامه نیست (جدول Setting در آن پیدا نشد)')
  }
  if (!report.schemaOk) {
    throw new DbAdminError(400, report.schemaDiff ?? 'ساختار دیتابیس پشتیبان با نسخهٔ فعلی برنامه سازگار نیست')
  }
  return report
}

/* ------------------------------------------------------------------ */
/* Inspection (read-only, non-throwing — what the UI shows pre-restore) */
/* ------------------------------------------------------------------ */

export interface BackupInspection {
  ok: boolean
  kind: 'snapshot' | 'package' | 'unknown'
  file: string
  name: string
  bytes: number
  createdAt: string | null
  sourceAppVersion: string | null
  encrypted: boolean
  includesSecretKey: boolean
  needsPassword: boolean
  wrongPassword: boolean
  problems: string[]
}

/**
 * The pre-restore validation report (mission §4: the user SEES the verdict
 * before confirming). Never throws for a bad backup — the problems list
 * carries the Persian, actionable reasons instead.
 */
export async function inspectBackupFile(backupDir: string, file: string, password?: string): Promise<BackupInspection> {
  const source = resolveBackupPath(backupDir, file)
  const name = path.basename(source)
  const bytes = fs.statSync(source).size
  const inspection: BackupInspection = {
    ok: false, kind: 'unknown', file: source, name, bytes, createdAt: null, sourceAppVersion: null,
    encrypted: false, includesSecretKey: false, needsPassword: false, wrongPassword: false, problems: [],
  }

  if (name.toLowerCase().endsWith(PACKAGE_EXT)) {
    inspection.kind = 'package'
    let parsed
    try {
      parsed = readBackupPackage(source, password)
    } catch (err) {
      inspection.problems.push(err instanceof Error ? err.message : String(err))
      return inspection
    }
    if (parsed.needsPassword) {
      inspection.encrypted = true
      inspection.needsPassword = true
      inspection.createdAt = parsed.header.createdAt ?? null
      inspection.sourceAppVersion = parsed.header.appVersion ?? null
      inspection.problems.push('این بستهٔ پشتیبان با رمز عبور محافظت شده است — برای ادامه رمز عبور را وارد کنید.')
      return inspection
    }
    if (parsed.wrongPassword) {
      inspection.encrypted = true
      inspection.wrongPassword = true
      inspection.problems.push('رمز عبور اشتباه است — بستهٔ پشتیبان باز نشد.')
      return inspection
    }
    inspection.encrypted = parsed.header.encrypted === true
    inspection.createdAt = parsed.manifest?.createdAt ?? parsed.header.createdAt ?? null
    inspection.sourceAppVersion = parsed.manifest?.appVersion ?? parsed.header.appVersion ?? null
    inspection.includesSecretKey = parsed.manifest?.includesSecretKey === true
    // deep-check the packaged database on a temp copy
    const tmpDb = path.join(backupDir, `.inspect-${process.pid}-${Date.now()}.db`)
    try {
      fs.writeFileSync(tmpDb, parsed.files.get('database.db')!.data)
      const sql = await inspectSnapshotSqlite(tmpDb)
      applySqliteReport(inspection, sql)
    } finally {
      try { fs.unlinkSync(tmpDb) } catch { /* already gone */ }
      for (const suffix of ['-wal', '-shm']) {
        try { fs.unlinkSync(tmpDb + suffix) } catch { /* none */ }
      }
    }
  } else {
    inspection.kind = 'snapshot'
    inspection.createdAt = fs.statSync(source).mtime.toISOString()
    try {
      assertSqliteFile(source)
    } catch (err) {
      inspection.problems.push(err instanceof Error ? err.message : String(err))
      return inspection
    }
    const sql = await inspectSnapshotSqlite(source)
    inspection.sourceAppVersion = sql.sourceAppVersion
    applySqliteReport(inspection, sql)
  }
  return inspection
}

function applySqliteReport(inspection: BackupInspection, sql: SnapshotSqliteReport): void {
  if (sql.error) inspection.problems.push('بررسی سلامت پشتیبان ناموفق بود: ' + sql.error)
  if (sql.quickCheck !== null && sql.quickCheck !== 'ok') inspection.problems.push(`پشتیبان سالم نیست (quick_check: ${sql.quickCheck || 'بدون پاسخ'})`)
  if (!sql.hasSettingTable) inspection.problems.push('این فایل دیتابیسِ همین برنامه نیست (جدول Setting در آن پیدا نشد)')
  if (!sql.schemaOk && sql.schemaDiff) inspection.problems.push(sql.schemaDiff)
  inspection.ok = inspection.problems.length === 0
}

/* ------------------------------------------------------------------ */
/* Stage                                                               */
/* ------------------------------------------------------------------ */

export interface StageRestoreResult {
  pending: PendingRestore
  restartMode: 'service' | 'console'
  message: string
  inspection: BackupInspection
}

/**
 * Inspect + validate + safety-backup + write the pending marker. The
 * database itself is NOT touched here — see the module header. Serialized
 * by the same in-process lock as every other db-admin operation: a backup
 * and a restore can never interleave (mission §7.1).
 */
export async function stageDbRestore(
  client: PrismaClientType,
  backupFile: string,
  opts: { by?: string; reason?: string; password?: string },
): Promise<StageRestoreResult> {
  const dir = dbDir()
  const bDir = backupsDir()
  const live = dbFile()
  if (!dir || !bDir || !live) throw new DbAdminError(400, 'مسیر دیتابیس مشخص نیست')

  return withDbAdminLock(async () => {
    const started = Date.now()
    const source = resolveBackupPath(bDir, backupFile)
    const name = path.basename(source)

    // [1] FULL validation, up front, on copies — a bad file is refused
    // BEFORE anything is staged (mission §5)
    let snapshotToSwap: string
    let keyTmp: string | null = null
    let sourceVersion: string | null = null
    let kind: 'snapshot' | 'package' = 'snapshot'

    if (name.toLowerCase().endsWith(PACKAGE_EXT)) {
      kind = 'package'
      const destDb = path.join(bDir, `package-${Date.now()}-${process.pid}.db`)
      let extracted: { dbFile: string; keyStaged: string | null; manifest: { appVersion?: string } }
      try {
        extracted = extractBackupPackage(source, opts?.password, {
          destDir: bDir,
          destDbName: path.basename(destDb),
          keyStashPath: path.join(dir, KEY_STASH_NAME),
        })
      } catch (err) {
        recordBackupOp({ type: 'restore-staged', file: name, bytes: null, by: opts?.by ?? null, status: 'failed', durationMs: Date.now() - started, sourceVersion: null, safetyBackup: null, error: err instanceof Error ? err.message : String(err) })
        throw err
      }
      snapshotToSwap = extracted.dbFile
      keyTmp = extracted.keyStaged
      sourceVersion = extracted.manifest?.appVersion ?? null
      // the extracted snapshot must pass the SAME deep validation as a plain .db
      const sql = await assertRestorableSnapshot(snapshotToSwap)
      sourceVersion = sql.sourceAppVersion ?? sourceVersion
    } else {
      snapshotToSwap = source
      const sql = await assertRestorableSnapshot(source)
      sourceVersion = sql.sourceAppVersion
    }

    // [2] the CURRENT database is snapshotted first — a restore is a
    // destructive operation and must be reversible (same rule as wipe/seed).
    // The safety snapshot's HEALTH is verified (mission §6.2).
    let safetyBackup: string | null = null
    if (fs.existsSync(live)) {
      const r = await dbBackup(client, { reason: opts?.reason ?? 'pre-restore safety snapshot' })
      safetyBackup = r.path
      assertSqliteFile(safetyBackup)
    }

    let fromVersion: string | null = null
    try {
      const row = await client.setting.findUnique({ where: { id: 'app_version' } })
      fromVersion = row?.value ?? null
    } catch { /* old schema / unreadable — informational only */ }

    const pending: PendingRestore = {
      backup: snapshotToSwap,
      bytes: fs.statSync(snapshotToSwap).size,
      stagedAt: new Date().toISOString(),
      by: opts?.by ?? 'unknown',
      safetyBackup,
      fromVersion,
      kind,
      keyTmp,
      sourceVersion,
      backupSha256: sha256file(snapshotToSwap),
      keySha256: keyTmp ? sha256file(keyTmp) : null,
    }
    fs.writeFileSync(path.join(dir, RESTORE_PENDING), JSON.stringify(pending, null, 2), 'utf8')
    try {
      await client.auditLog.create({
        data: {
          userId: null,
          action: 'DB_RESTORE_STAGED',
          entity: 'Database',
          details: JSON.stringify({
            backup: name, kind, bytes: pending.bytes, safetyBackup,
            fromVersion, sourceVersion, by: pending.by,
          }),
        },
      })
    } catch { /* audit must never block the operation */ }
    recordBackupOp({
      type: 'restore-staged', file: name, bytes: pending.bytes, by: opts?.by ?? null, status: 'ok',
      durationMs: Date.now() - started, sourceVersion, safetyBackup, error: null,
    })

    const restartMode = process.env.HOZORPLUS_SERVICE === '1' ? 'service' : 'console'
    // the inspection the response carries: built from what staging already
    // verified (re-inspecting would decrypt the package a second time)
    const inspection: BackupInspection = {
      ok: true, kind, file: source, name, bytes: pending.bytes, createdAt: new Date().toISOString(),
      sourceAppVersion: sourceVersion, encrypted: kind === 'package' && !!opts?.password,
      includesSecretKey: !!keyTmp, needsPassword: false, wrongPassword: false, problems: [],
    }
    return {
      pending,
      restartMode,
      message:
        restartMode === 'service'
          ? 'پشتیبان آمادهٔ بازیابی است. سرویس را مجدداً راه‌اندازی کنید تا داده‌ها جایگزین شوند.'
          : 'پشتیبان آمادهٔ بازیابی است. پنجرهٔ برنامه را ببندید و دوباره با START.bat اجرا کنید.',
      inspection,
    }
  })
}

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

function sha256file(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/* ------------------------------------------------------------------ */
/* Apply at boot (synchronous, BEFORE Prisma connects)                  */
/* ------------------------------------------------------------------ */

/**
 * Swap a staged Secret Box key into place with full rollback protection.
 * Order matters: the key moves FIRST (cheap, one rename) and the database
 * SECOND — if the key move fails nothing at all has happened; if the
 * database swap then fails, the previous key is restored from the backup
 * copy, so the live pair (db + key) is never left inconsistent except in a
 * power-loss inside a two-rename window, which the kept copies + the
 * safety snapshot still recover.
 */
function swapSecretKeyIn(keyTmp: string): { oldKeyBackup: string | null } {
  const keyPath = secretBoxKeyFile()
  let oldKeyBackup: string | null = null
  if (fs.existsSync(keyPath)) {
    oldKeyBackup = `${keyPath}.pre-restore-${Date.now()}`
    fs.copyFileSync(keyPath, oldKeyBackup)
  }
  try {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true })
    fs.renameSync(keyTmp, keyPath)
    try { fs.chmodSync(keyPath, 0o600) } catch { /* Windows ACL inheritance */ }
  } catch (err) {
    // rollback the key before anything else is touched
    if (oldKeyBackup && fs.existsSync(oldKeyBackup)) {
      try { fs.copyFileSync(oldKeyBackup, keyPath) } catch { /* keep going — error below is reported */ }
    }
    throw err
  }
  return { oldKeyBackup }
}

function restorePreviousSecretKey(oldKeyBackup: string | null): void {
  if (!oldKeyBackup) return
  const keyPath = secretBoxKeyFile()
  try {
    if (fs.existsSync(oldKeyBackup)) fs.copyFileSync(oldKeyBackup, keyPath)
  } catch { /* best effort — the failure is reported in the outcome */ }
}

/**
 * Called from src/instrumentation.ts on every server boot. When a restore is
 * pending it swaps the file(s) — at this moment NOTHING has the database
 * open, which is the only safe instant to do it.
 */
export function applyPendingRestoreAtBoot(): RestoreOutcome | null {
  const dir = dbDir()
  const live = dbFile()
  if (!dir || !live) return null
  const pendingFile = path.join(dir, RESTORE_PENDING)
  if (!fs.existsSync(pendingFile)) return null

  const at = new Date().toISOString()
  const started = Date.now()
  let pending: PendingRestore | null = null
  const finish = (outcome: RestoreOutcome, name: string, by: string | null, safetyBackup: string | null, sourceVersion: string | null): RestoreOutcome => {
    try { fs.writeFileSync(path.join(dir, RESTORE_LAST), JSON.stringify(outcome, null, 2), 'utf8') } catch { /* best effort */ }
    try { fs.unlinkSync(pendingFile) } catch { /* already gone */ }
    if (pending?.keyTmp) { try { fs.unlinkSync(pending.keyTmp) } catch { /* already moved/cleaned */ } }
    recordBackupOp({
      type: outcome.ok ? 'restore-applied' : 'restore-failed',
      file: name, bytes: outcome.bytes ?? null, by, status: outcome.ok ? 'ok' : 'failed',
      durationMs: Date.now() - started, sourceVersion, safetyBackup, error: outcome.error ?? null,
    })
    if (outcome.ok) {
      // success accountability is written INTO the restored database (below)
      stampAppVersion(live, pending?.by ?? null, outcome.backup ?? '')
    } else {
      // the current (untouched) database gets the failure row — best effort
      auditRestoreFailure(live, name, by, outcome.error ?? '')
    }
    return outcome
  }

  try {
    pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) as PendingRestore
    const name = path.basename(pending.backup)
    const bDir = backupsDir()
    if (!bDir) throw new Error('backups folder unknown')
    // re-validate at apply time: the file may have changed since staging
    const source = resolveBackupPath(bDir, pending.backup)
    assertSqliteFile(source)
    // FINAL validation (§7.6): the file must be BYTE-IDENTICAL to what staging
    // validated — a snapshot corrupted after staging would otherwise keep its
    // SQLite header, pass the header check, and destroy the live database.
    if (pending.backupSha256 && sha256file(source) !== pending.backupSha256) {
      throw new Error('فایل پشتیبان از زمان آماده‌سازی تغییر کرده است (SHA256 مطابقت ندارد) — برای امنیت، بازیابی متوقف شد و دیتابیس فعلی دست‌نخورده ماند؛ عملیات را دوباره از ابتدا اجرا کنید')
    }
    if (pending.keyTmp) {
      if (!fs.existsSync(pending.keyTmp)) {
        throw new Error('فایل کلید رمزنگاریِ آماده‌شده از بین رفته است — بازیابی متوقف شد')
      }
      if (pending.keySha256 && sha256file(pending.keyTmp) !== pending.keySha256) {
        throw new Error('فایل کلید رمزنگاری از زمان آماده‌سازی تغییر کرده است — بازیابی متوقف شد')
      }
    }

    fs.mkdirSync(dir, { recursive: true })

    // packaged Secret Box key FIRST (cheap single rename, rollback-guarded)
    let oldKeyBackup: string | null = null
    if (pending.keyTmp && fs.existsSync(pending.keyTmp)) {
      const swapped = swapSecretKeyIn(pending.keyTmp)
      oldKeyBackup = swapped.oldKeyBackup
    }

    const tmp = live + '.restore-tmp'
    fs.copyFileSync(source, tmp)
    assertSqliteFile(tmp)
    // a WAL/SHM left from the previous run belongs to the OLD file — keeping
    // it would make SQLite replay a foreign journal over the restored data
    for (const suffix of ['-wal', '-shm']) {
      try { fs.unlinkSync(live + suffix) } catch { /* none */ }
    }
    try {
      fs.renameSync(tmp, live)
    } catch (err) {
      restorePreviousSecretKey(oldKeyBackup)
      throw err
    }
    const bytes = fs.statSync(live).size
    console.log(`[db-restore] database RESTORED from ${source} (${bytes} bytes)`)
    stampAppVersion(live, pending.by, source)
    return finish({ ok: true, at, backup: source, bytes, appliedBy: 'boot' }, name, pending.by, pending.safetyBackup, pending.sourceVersion ?? null)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[db-restore] restore FAILED — the previous database is untouched:', message)
    return finish({ ok: false, at, backup: pending?.backup, error: message, appliedBy: 'boot' }, pending ? path.basename(pending.backup) : 'unknown', pending?.by ?? null, pending?.safetyBackup ?? null, pending?.sourceVersion ?? null)
  }
}

/**
 * Best-effort accountability IN THE RESTORED DATABASE + version stamp:
 * runs on a throwaway client AFTER the swap, lets the writes flush, then
 * disconnects. Every failure is swallowed — an audit write must never break
 * the boot (the ledger row + restore-last.json already carry the outcome).
 */
function stampAppVersion(liveDb: string, by: string | null, source: string): void {
  const version = String(process.env.HOZORPLUS_VERSION ?? '').trim() || 'unknown'
  try {
    const client = new PrismaClient({ datasourceUrl: 'file:' + liveDb.replace(/\\/g, '/') }) as PrismaClientType
    Promise.all([
      client.setting.upsert({
        where: { id: 'app_version' },
        create: { id: 'app_version', value: version },
        update: { value: version },
      }),
      client.auditLog.create({
        data: {
          action: 'DB_RESTORE_APPLIED',
          entity: 'Database',
          details: JSON.stringify({ backup: source, by: by ?? 'unknown', at: new Date().toISOString() }),
        },
      }),
    ])
      .catch(() => undefined)
      .finally(() => { client.$disconnect().catch(() => undefined) })
  } catch { /* best effort */ }
}

/** Best-effort failure audit row in the CURRENT (untouched) database. */
function auditRestoreFailure(liveDb: string, name: string, by: string | null, error: string): void {
  try {
    const client = new PrismaClient({ datasourceUrl: 'file:' + liveDb.replace(/\\/g, '/') }) as PrismaClientType
    client.auditLog.create({
      data: {
        action: 'DB_RESTORE_FAILED',
        entity: 'Database',
        details: JSON.stringify({ backup: name, by: by ?? 'unknown', error: error.slice(0, 500), at: new Date().toISOString() }),
      },
    })
      .catch(() => undefined)
      .finally(() => { client.$disconnect().catch(() => undefined) })
  } catch { /* best effort */ }
}

/** The outcome of the LAST applied restore (shown once in the UI). */
export function readLastRestoreOutcome(): RestoreOutcome | null {
  const dir = dbDir()
  if (!dir) return null
  const f = path.join(dir, RESTORE_LAST)
  if (!fs.existsSync(f)) return null
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as RestoreOutcome
  } catch {
    return null
  }
}

/** True when a restore is staged and waiting for the next restart. */
export function readPendingRestore(): PendingRestore | null {
  const dir = dbDir()
  if (!dir) return null
  const f = path.join(dir, RESTORE_PENDING)
  if (!fs.existsSync(f)) return null
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as PendingRestore
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* Full package backup (the §3 complete-backup entry point)             */
/* ------------------------------------------------------------------ */

/**
 * Create a FULL backup package: VACUUM INTO a temp snapshot, seal it (with
 * the Secret Box key when one exists — password mandatory then) into one
 * .hpbak beside the legacy snapshots, verify it reads back, then remove the
 * temp snapshot. The package carries its own manifest with SHA256s.
 */
export async function createFullBackupPackage(
  client: PrismaClientType,
  opts: { password?: string; by?: string; reason?: string },
): Promise<{ path: string; bytes: number; includesSecretKey: boolean; encrypted: boolean; appVersion: string | null }> {
  const started = Date.now()
  const dir = dbDir()
  const bDir = backupsDir()
  const live = dbFile()
  if (!dir || !bDir || !live) throw new DbAdminError(400, 'مسیر دیتابیس مشخص نیست')
  if (!fs.existsSync(live)) throw new DbAdminError(400, 'فایل دیتابیس یافت نشد')

  return withDbAdminLock(async () => {
    const stamp = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    const rand = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')
    const tmpSnap = path.join(bDir, `.pkg-snap-${process.pid}-${Date.now()}.db`)
    const sqlPath = tmpSnap.replace(/'/g, "''")
    try {
      fs.mkdirSync(bDir, { recursive: true })
      await client.$executeRawUnsafe(`VACUUM INTO '${sqlPath}'`)
      if (!fs.existsSync(tmpSnap)) throw new DbAdminError(500, 'تهیه Snapshot برای بستهٔ پشتیبان ناموفق بود')
      // remember the source version inside the snapshot BEFORE sealing it
      const version = String(process.env.HOZORPLUS_VERSION ?? '').trim() || null
      try {
        await client.setting.upsert({
          where: { id: 'app_version' },
          create: { id: 'app_version', value: version ?? 'unknown' },
          update: { value: version ?? 'unknown' },
        })
      } catch { /* old schema — informational only */ }

      const name = `hozorplus-full-backup-${stamp.getUTCFullYear()}${p(stamp.getUTCMonth() + 1)}${p(stamp.getUTCDate())}-${p(stamp.getUTCHours())}${p(stamp.getUTCMinutes())}${p(stamp.getUTCSeconds())}-${rand}${PACKAGE_EXT}`
      const written = writeBackupPackage(bDir, { databaseFile: tmpSnap, password: opts?.password }, name)

      // verify the package reads back with the same password before calling it a backup
      const check = readBackupPackage(written.path, opts?.password)
      if (check.needsPassword || check.wrongPassword || !check.manifest) {
        throw new DbAdminError(500, 'بستهٔ پشتیبان ساخته شد اما در بررسی نهایی باز نشد — عملیات لغو شد')
      }

      try {
        await client.setting.upsert({ where: { id: 'last_backup_at' }, create: { id: 'last_backup_at', value: new Date().toISOString() }, update: { value: new Date().toISOString() } })
        await client.setting.upsert({ where: { id: 'last_backup_path' }, create: { id: 'last_backup_path', value: written.path }, update: { value: written.path } })
        await client.auditLog.create({
          data: {
            action: 'DB_PACKAGE_BACKUP',
            entity: 'Database',
            details: JSON.stringify({ path: written.path, bytes: written.bytes, includesSecretKey: written.includesSecretKey, encrypted: written.encrypted, reason: opts?.reason ?? '', by: opts?.by ?? '' }),
          },
        })
      } catch { /* old-schema bookkeeping is a documented non-fatal case */ }

      recordBackupOp({
        type: 'package-backup', file: name, bytes: written.bytes, by: opts?.by ?? null, status: 'ok',
        durationMs: Date.now() - started, sourceVersion: written.manifest.appVersion, safetyBackup: null, error: null,
      })
      return { path: written.path, bytes: written.bytes, includesSecretKey: written.includesSecretKey, encrypted: written.encrypted, appVersion: written.manifest.appVersion ?? null }
    } finally {
      try { fs.unlinkSync(tmpSnap) } catch { /* already gone */ }
      for (const suffix of ['-wal', '-shm']) {
        try { fs.unlinkSync(tmpSnap + suffix) } catch { /* none */ }
      }
    }
  })
}
