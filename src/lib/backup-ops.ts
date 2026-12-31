/**
 * v1.12.0 — Backup/Restore OPERATIONS LEDGER (mission §11).
 * =====================================================================
 * A durable, append-only record of every backup/restore operation — shown
 * in Settings → Database («تاریخچهٔ عملیات»): type, file, date/time, size,
 * source version, status, duration, acting user, result/error.
 *
 * WHY A FILE AND NOT A DATABASE TABLE:
 *   * The ledger must record FAILED restores and the outcome of a swap —
 *     but a restore REPLACES the database, so any row written into the
 *     current database disappears with the swap (the DB_RESTORE_STAGED
 *     audit row ends up inside the pre-restore safety snapshot). The
 *     ledger lives BESIDE the database and survives every swap.
 *   * No schema change is needed — an old backup restored onto a new
 *     install keeps the feature working (a new table would be missing
 *     after restoring an older snapshot).
 *   AuditLog rows are STILL written (accountability inside the database,
 *     best-effort) — the two mechanisms complement each other.
 *
 * Format: JSON Lines in db\backup-ops.json, newest last, capped at
 * LEDGER_MAX entries (the head is trimmed on append — it is a UI history,
 * not an audit archive; the AuditLog keeps the permanent record).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'fs'
import path from 'path'
import { resolveSqliteFile } from './db-admin'

const LEDGER_FILE = 'backup-ops.json'
export const LEDGER_MAX = 400

export type BackupOpType =
  | 'backup' // plain .db snapshot (dbBackup)
  | 'package-backup' // full .hpbak package
  | 'upload' // a backup file uploaded through the UI
  | 'restore-staged' // validated + safety snapshot + marker written
  | 'restore-applied' // the boot-time swap succeeded
  | 'restore-failed' // refused, or the swap failed (previous DB intact)

export interface BackupOpEntry {
  id: string
  at: string
  type: BackupOpType
  /** display file name (basename only — never a full path with user names) */
  file: string
  bytes: number | null
  by: string | null
  status: 'ok' | 'failed'
  durationMs: number | null
  /** app version the backup was taken on (source version) */
  sourceVersion: string | null
  safetyBackup: string | null
  error: string | null
}

function ledgerFile(): string | null {
  const dbPath = resolveSqliteFile(process.env.DATABASE_URL)
  if (!dbPath) return null
  return path.join(path.dirname(dbPath), LEDGER_FILE)
}

function newId(): string {
  // no crypto dependency needed for a UI-history id: time + pid + random
  return `${Date.now().toString(36)}-${process.pid.toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`
}

/** Append one entry (atomic tmp+rename, capped history). Never throws — a
 *  ledger failure must never break the operation it describes. */
export function recordBackupOp(entry: Omit<BackupOpEntry, 'id' | 'at'> & { at?: string }): BackupOpEntry | null {
  const file = ledgerFile()
  if (!file) return null
  try {
    const full: BackupOpEntry = {
      id: newId(),
      at: entry.at ?? new Date().toISOString(),
      type: entry.type,
      file: entry.file,
      bytes: entry.bytes ?? null,
      by: entry.by ?? null,
      status: entry.status,
      durationMs: entry.durationMs ?? null,
      sourceVersion: entry.sourceVersion ?? null,
      safetyBackup: entry.safetyBackup ?? null,
      error: entry.error ?? null,
    }
    let lines: string[] = []
    if (existsSync(file)) {
      lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().startsWith('{'))
    }
    lines.push(JSON.stringify(full))
    if (lines.length > LEDGER_MAX) lines = lines.slice(lines.length - LEDGER_MAX)
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + `.tmp-${process.pid}`
    writeFileSync(tmp, lines.join('\n') + '\n', 'utf8')
    renameSync(tmp, file)
    return full
  } catch {
    return null
  }
}

/** Newest-first history for the UI. Never throws. */
export function readBackupOps(limit = 25): BackupOpEntry[] {
  const file = ledgerFile()
  if (!file || !existsSync(file)) return []
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().startsWith('{'))
    const entries: BackupOpEntry[] = []
    for (const line of lines) {
      try { entries.push(JSON.parse(line) as BackupOpEntry) } catch { /* skip a torn line */ }
    }
    return entries.reverse().slice(0, Math.max(1, limit))
  } catch {
    return []
  }
}

/** Remove the ledger (used by tests only). */
export function resetBackupOpsForTests(): void {
  const file = ledgerFile()
  if (file && existsSync(file)) { try { unlinkSync(file) } catch { /* ignore */ } }
}
