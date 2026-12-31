#!/usr/bin/env npx tsx
/**
 * v1.12.0 — generate src/lib/expected-schema.ts (the schema FINGERPRINT).
 * =====================================================================
 * The restore feature must refuse a backup whose database schema does not
 * match the app: a snapshot from an older release would boot into "table/
 * column not found" errors, and one from a NEWER release could silently
 * drop data the current code cannot understand. Version strings alone are
 * not proof — the honest check is the schema itself.
 *
 * This script pushes prisma/schema.prisma onto a THROWAWAY database
 * (test-db-guard: refuses any path outside TMP) and records, for every
 * table, its columns (name|type|notnull|pk). The generated module is the
 * single committed fingerprint; src/lib/db-restore.ts compares every
 * candidate snapshot against it, and the restore suite (section G) fails
 * CI if the committed fingerprint ever drifts from schema.prisma.
 *
 * Run:  npx tsx scripts/gen-schema-fingerprint.ts            (write in place)
 *       npx tsx scripts/gen-schema-fingerprint.ts --check    (exit 1 on drift)
 */
import { spawnSync } from 'child_process'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs'
import path from 'path'
import { PrismaClient } from '@prisma/client'
import { generateTestDatabasePath, assertTestOwnedDatabasePath, sqliteUrl } from './test-db-guard'

const ROOT = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR_FINGERPRINT || '/tmp/schema-fingerprint'
const DB_FILE = generateTestDatabasePath(TMP)
const DB_URL = sqliteUrl(DB_FILE)

/** Internal SQLite bookkeeping tables — never part of the app schema. */
const INTERNAL_TABLE_PREFIXES = ['sqlite_', '_prisma_']

export interface SchemaFingerprint {
  tables: Record<string, string[]>
}

/** Read tables→columns from a REAL sqlite database (PRAGMA, not string SQL). */
export async function readSchemaFingerprint(url: string): Promise<SchemaFingerprint> {
  const client = new PrismaClient({ datasourceUrl: url } as never)
  try {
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
      // canonical per-column record: name|declared type|notnull|pk
      out[name] = cols
        .map((c) => `${c.name}|${String(c.type).toLowerCase()}|${c.notnull ? 1 : 0}|${c.pk ? 1 : 0}`)
        .sort()
    }
    return { tables: out }
  } finally {
    await client.$disconnect().catch(() => undefined)
  }
}

function render(fingerprint: SchemaFingerprint): string {
  const body = JSON.stringify(fingerprint.tables, null, 2)
    .split('\n')
    .map((l) => (l.trim().startsWith('"') || l.trim().startsWith('[') || l.trim().startsWith(']') || l === '}' ? '  ' + l.trimEnd().replace(/^ {2}/, '') : l))
    .join('\n')
  return `/* eslint-disable */
/**
 * GENERATED FILE — do not edit by hand.
 * Source of truth: prisma/schema.prisma → scripts/gen-schema-fingerprint.ts
 *
 * v1.12.0 — the schema fingerprint the restore feature compares every
 * candidate backup against (see src/lib/db-restore.ts): a snapshot whose
 * tables/columns differ from this map is REFUSED, because the running app
 * could neither read an older schema nor preserve a newer one. Regenerate
 * with:  npx tsx scripts/gen-schema-fingerprint.ts
 * CI fails if this file drifts from schema.prisma (restore suite, section G).
 */
export const EXPECTED_SCHEMA_TABLES: Record<string, string[]> = ${body}
`
}

async function main() {
  mkdirSync(TMP, { recursive: true })
  assertTestOwnedDatabasePath(DB_FILE, TMP)

  const push = spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: DB_URL },
    encoding: 'utf-8',
    timeout: 240_000,
  })
  if (push.status !== 0) {
    console.error((push.stderr || push.stdout || '').slice(-2000))
    process.exit(1)
  }

  const fingerprint = await readSchemaFingerprint(DB_URL)
  const rendered = render(fingerprint)
  const target = path.join(ROOT, 'src/lib/expected-schema.ts')

  if (process.argv.includes('--check')) {
    const current = readFileSync(target, 'utf-8')
    if (current !== rendered) {
      console.error('DRIFT: src/lib/expected-schema.ts does not match prisma/schema.prisma.')
      console.error('Regenerate with:  npx tsx scripts/gen-schema-fingerprint.ts')
      process.exit(1)
    }
    console.log(`fingerprint OK (${Object.keys(fingerprint.tables).length} tables) — no drift`)
  } else {
    writeFileSync(target, rendered, 'utf-8')
    console.log(`written ${path.relative(ROOT, target)} (${Object.keys(fingerprint.tables).length} tables)`)
  }
  rmSync(path.dirname(DB_FILE), { recursive: true, force: true })
}

main().catch((e) => { console.error(e); process.exit(1) })
