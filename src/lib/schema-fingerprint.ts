/**
 * v1.12.0 — schema fingerprint comparison (restore compatibility gate).
 * =====================================================================
 * A candidate backup is only restorable when ITS database schema matches
 * what this app's Prisma client expects. Version strings can lie or be
 * absent (older snapshots never stamped app_version); the schema itself
 * cannot. The expected map is the committed src/lib/expected-schema.ts
 * (generated from prisma/schema.prisma by scripts/gen-schema-fingerprint.ts,
 * drift-checked in CI), and the candidate's real schema is read with PRAGMA
 * from a COPY of the snapshot — never from the original file.
 */
import type { PrismaClient as PrismaClientType } from '@prisma/client'
import { EXPECTED_SCHEMA_TABLES } from './expected-schema'
import { DbAdminError } from './db-admin'

/** Internal SQLite bookkeeping — never part of the app schema. */
const INTERNAL_TABLE_PREFIXES = ['sqlite_', '_prisma_']

export interface SchemaFingerprint {
  tables: Record<string, string[]>
}

export interface SchemaDiff {
  ok: boolean
  missingTables: string[]
  extraTables: string[]
  /** per-table column differences for tables present in both */
  columnDiffs: Array<{ table: string; missing: string[]; extra: string[] }>
}

/** Read tables→column records ("name|type|notnull|pk") from a sqlite URL. */
export async function readSchemaFingerprint(client: PrismaClientType): Promise<SchemaFingerprint> {
  const tables = await client.$queryRawUnsafe<Array<{ name: string }>>(
    "SELECT name FROM sqlite_master WHERE type='table'",
  )
  const sorted = tables
    .map((t) => String(t.name))
    .filter((n) => !INTERNAL_TABLE_PREFIXES.some((p) => n.startsWith(p)))
    .sort()
  const out: Record<string, string[]> = {}
  for (const name of sorted) {
    const cols = await client.$queryRawUnsafe<Array<{ name: string; type: string; notnull: number; pk: number }>>(
      `PRAGMA table_info(${JSON.stringify(name)})`,
    )
    out[name] = cols
      .map((c) => `${c.name}|${String(c.type).toLowerCase()}|${c.notnull ? 1 : 0}|${c.pk ? 1 : 0}`)
      .sort()
  }
  return { tables: out }
}

/** Compare a snapshot's fingerprint against the app's expected schema. */
export function diffAgainstExpectedSchema(actual: SchemaFingerprint): SchemaDiff {
  const expected = EXPECTED_SCHEMA_TABLES
  const actualNames = Object.keys(actual.tables).sort()
  const expectedNames = Object.keys(expected).sort()
  const missingTables = expectedNames.filter((t) => !(t in actual.tables))
  const extraTables = actualNames.filter((t) => !(t in expected))
  const columnDiffs: SchemaDiff['columnDiffs'] = []
  for (const t of expectedNames) {
    if (!(t in actual.tables)) continue
    const a = actual.tables[t]
    const e = expected[t]
    const missing = e.filter((c) => !a.includes(c))
    const extra = a.filter((c) => !e.includes(c))
    if (missing.length || extra.length) columnDiffs.push({ table: t, missing, extra })
  }
  return { ok: missingTables.length === 0 && extraTables.length === 0 && columnDiffs.length === 0, missingTables, extraTables, columnDiffs }
}

/** Persian, actionable message for an incompatible snapshot (§5: halt + explain). */
export function describeSchemaDiff(diff: SchemaDiff): string {
  const parts: string[] = []
  if (diff.missingTables.length) parts.push(`جدول‌های غایب: ${diff.missingTables.slice(0, 6).join('، ')}${diff.missingTables.length > 6 ? ' و…' : ''}`)
  if (diff.extraTables.length) parts.push(`جدول‌های اضافه: ${diff.extraTables.slice(0, 6).join('، ')}${diff.extraTables.length > 6 ? ' و…' : ''}`)
  for (const d of diff.columnDiffs.slice(0, 6)) {
    if (d.missing.length) parts.push(`ستون‌های غایب در ${d.table}: ${d.missing.map((c) => c.split('|')[0]).join('، ')}`)
    if (d.extra.length) parts.push(`ستون‌های اضافه در ${d.table}: ${d.extra.map((c) => c.split('|')[0]).join('، ')}`)
  }
  return parts.join('؛ ')
}

/**
 * Full compatibility verdict for a snapshot COPY (the caller already opened
 * a throwaway Prisma client on it). Throws DbAdminError(400) with a clear,
 * honest reason when the snapshot cannot be restored into THIS app.
 */
export async function assertSnapshotSchemaCompatible(client: PrismaClientType): Promise<void> {
  const fingerprint = await readSchemaFingerprint(client)
  const diff = diffAgainstExpectedSchema(fingerprint)
  if (!diff.ok) {
    throw new DbAdminError(
      400,
      'این پشتیبان با ساختار دیتابیس نسخهٔ فعلی برنامه سازگار نیست و بازیابی آن متوقف شد: ' +
        describeSchemaDiff(diff) +
        '. اگر این پشتیبان از نسخهٔ قدیمی‌تری است، ابتدا همان نسخه را نصب کنید، پشتیبان را بازیابی و سپس با نصب‌کنندهٔ نسخهٔ جدید ارتقا دهید.',
    )
  }
}
