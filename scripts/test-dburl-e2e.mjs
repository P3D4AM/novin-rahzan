#!/usr/bin/env node
/**
 * v1.9.3 (§1.1) — E2E: database path with spaces / parentheses / `!`.
 * =====================================================================
 * Proves, with a REAL launcher boot (not just the URL builder):
 *
 *   1. the shared URL builder (scripts/lib/dburl.cjs) produces RAW paths —
 *      spaces, `!`, `(`, `)` and backslashes survive verbatim, nothing is
 *      percent-encoded, non-ASCII is refused;
 *   2. the INSTALLER's URL (scripts/dburl-from-path.mjs CLI) and the
 *      LAUNCHER's URL (scripts/start-windows.js via the same module) are
 *      EXACTLY equal for the same install root;
 *   3. an "install" into a path carrying the same hazard characters as
 *      C:\Ho!zor Plus\Installer (E2e) creates the database at the exact
 *      expected path, and the real launcher BOOTS against THAT database
 *      (login with a credential seeded directly into the installer-created
 *      file proves the launcher opened the SAME file);
 *   4. running the app creates NO second database file and NO junk-named
 *      (`%20`-style) directory anywhere under the install tree.
 *
 * The boot part needs a production build (.next/standalone). It is never
 * skipped silently: without a build the suite FAILS with an explicit
 * message (set HOZOR_SKIP_BOOT=1 only for quick local unit runs — CI never
 * sets it).
 */
import { spawnSync, spawn } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { dbUrlFromPath, nonAsciiPathError } = await import('./lib/dburl.cjs')

let passed = 0
let failed = 0
const failures = []
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  \u2714 ${name}`)
  } else {
    failed++
    failures.push(name + (detail ? ` — ${detail}` : ''))
    console.log(`  \u2718 ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

console.log('== v1.9.3 §1.1: database path E2E (spaces / parens / !) ==\n')

/* ---------- 1) shared builder unit matrix ---------- */
{
  check('space path stays RAW (no %20)', dbUrlFromPath('/tmp/Ho zor/db/custom.db') === 'file:/tmp/Ho zor/db/custom.db')
  check('full hazard path (space + ! + parens) stays RAW', dbUrlFromPath('/tmp/Ho!zor Plus/Installer (E2e)/db/custom.db') === 'file:/tmp/Ho!zor Plus/Installer (E2e)/db/custom.db')
  check('backslashes become forward slashes, nothing else changes', dbUrlFromPath('C:\\Ho!zor Plus\\Installer (E2e)\\db\\custom.db') === 'file:C:/Ho!zor Plus/Installer (E2e)/db/custom.db')
  check('no percent-encoding is ADDED (raw passthrough, even for a path that itself contains %)', dbUrlFromPath('/tmp/a b!c(d)e%f#g$h') === 'file:/tmp/a b!c(d)e%f#g$h')
  check('non-ASCII path refused with a reason', nonAsciiPathError('/tmp/پوشه') !== null)
  check('ASCII path passes the guard', nonAsciiPathError('/tmp/Ho!zor Plus (E2e)') === null)
  check('empty path throws', (() => { try { dbUrlFromPath(''); return false } catch { return true } })())
}

/* ---------- 2) installer URL === launcher URL (same module) ---------- */
{
  const appDir = '/opt/Ho!zor Plus/Installer (E2e)'
  const installerUrl = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'dburl-from-path.mjs'), path.join(appDir, 'db', 'custom.db')], { encoding: 'utf8' })
  check('dburl-from-path.mjs CLI exits 0 on the hazard path', installerUrl.status === 0, (installerUrl.stderr || '').slice(0, 120))
  const fromCli = installerUrl.stdout.trim()
  const fromLauncherModule = dbUrlFromPath(path.join(appDir, 'db', 'custom.db'))
  check('installer CLI URL === launcher module URL (byte-for-byte)', fromCli === fromLauncherModule, `${fromCli} vs ${fromLauncherModule}`)
  check('the shared URL contains the RAW hazard characters', fromCli.includes('Ho!zor Plus/Installer (E2e)') && !fromCli.includes('%'))
}

/* ---------- 3) REAL launcher boot from a hazard path ---------- */
const SKIP_BOOT = process.env.HOZOR_SKIP_BOOT === '1'
const HAS_BUILD = existsSync(path.join(ROOT, '.next', 'standalone', 'server.js'))
if (SKIP_BOOT) {
  console.log('\n  [SKIP] HOZOR_SKIP_BOOT=1 — launcher boot section skipped (CI never sets this)')
} else if (!HAS_BUILD) {
  check('production build present (.next/standalone/server.js) — run `npm run build` first', false)
} else {
  const TMP = mkdtempSync(path.join(tmpdir(), 'hozor-dburl-e2e-'))
  const APP = path.join(TMP, 'Ho!zor Plus', 'Installer (E2e)')
  const DB = path.join(APP, 'db', 'custom.db')
  let launcher = null
  try {
    mkdirSync(path.join(APP, 'db'), { recursive: true })
    mkdirSync(path.join(APP, 'scripts', 'lib'), { recursive: true })
    // a minimal "installed" tree: launcher + its shared lib + realtime + build
    copyFileSync(path.join(ROOT, 'scripts', 'start-windows.js'), path.join(APP, 'scripts', 'start-windows.js'))
    copyFileSync(path.join(ROOT, 'scripts', 'lib', 'dburl.cjs'), path.join(APP, 'scripts', 'lib', 'dburl.cjs'))
    // v1.12.0: the launcher also resolves PORT/RT_PORT from .env through
    // scripts/lib/envfile.cjs — a real install ships it next to dburl.cjs,
    // so the staged tree must too (otherwise this suite would test a tree
    // that cannot exist).
    copyFileSync(path.join(ROOT, 'scripts', 'lib', 'envfile.cjs'), path.join(APP, 'scripts', 'lib', 'envfile.cjs'))
    // v1.10.3: the launcher now requires the SHARED single-instance lock —
    // a real install ships it at scripts/service/single-instance.cjs
    mkdirSync(path.join(APP, 'scripts', 'service'), { recursive: true })
    copyFileSync(path.join(ROOT, 'scripts', 'service', 'single-instance.cjs'), path.join(APP, 'scripts', 'service', 'single-instance.cjs'))
    copyFileSync(path.join(ROOT, 'package.json'), path.join(APP, 'package.json'))
    writeFileSync(path.join(APP, '.env'), `DATABASE_URL=${dbUrlFromPath(DB)}\n`)
    spawnSync('cp', ['-r', path.join(ROOT, 'mini-services'), path.join(APP, 'mini-services')])
    // a real install has node_modules (INSTALL.bat stage 2) — the realtime
    // service resolves socket.io from it; the standalone web server keeps its
    // own bundled copy. A symlink stands in for the installed tree.
    spawnSync('ln', ['-s', path.join(ROOT, 'node_modules'), path.join(APP, 'node_modules')])
    spawnSync('cp', ['-r', path.join(ROOT, '.next', 'standalone'), path.join(APP, '.next-standalone')])
    mkdirSync(path.join(APP, '.next'), { recursive: true })
    spawnSync('mv', [path.join(APP, '.next-standalone'), path.join(APP, '.next', 'standalone')])
    // instrumentation (server bootstrap) + prisma client come from the repo's
    // standalone bundle; the realtime service only needs socket.io from it.
    check('installed tree prepared under the hazard path', existsSync(path.join(APP, '.next', 'standalone', 'server.js')))

    // ---- INSTALLER side: URL + schema + a login credential, directly in the file
    const dbUrl = dbUrlFromPath(DB)
    const push = spawnSync('npx', ['prisma', 'db', 'push', '--skip-generate'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, DATABASE_URL: dbUrl }, timeout: 180_000,
    })
    check('installer schema creation (prisma db push) at the hazard path exits 0', push.status === 0, (push.stderr || '').slice(-200))
    check('the database file exists at the EXACT expected path', existsSync(DB))
    check('no junk-named (percent-encoded) entries under the install tree', !scanPercents(TMP), scanPercents(TMP) || '')

    // seed an admin credential straight into the installer-created file
    const seed = spawnSync('npx', ['tsx', '-e', `
      process.env.DATABASE_URL = ${JSON.stringify(dbUrl)}
      async function main() {
        const { PrismaClient } = (await import('@prisma/client'))
        const { hashPassword } = (await import('./src/lib/auth-hash'))
        const db = new PrismaClient()
        await db.user.create({ data: { username: 'e2eadmin', passwordHash: hashPassword('e2e-pass-123'), role: 'SUPER_ADMIN', fullName: 'E2E' } })
        await db.setting.create({ data: { id: 'e2e_marker', value: 'written-by-installer-side' } })
        await db.\$disconnect()
      }
      main().catch((e) => { console.error(e); process.exit(1) })
    `], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 })
    check('login credential + marker row seeded into the installer-created DB', seed.status === 0, (seed.stderr || '').slice(-300))

    // ---- LAUNCHER side: boot the REAL start-windows.js from the hazard path
    const PORT = String(3100 + Math.floor(Math.random() * 400))
    const RT_PORT = String(3600 + Math.floor(Math.random() * 300))
    launcher = spawn(process.execPath, ['scripts/start-windows.js'], {
      cwd: APP,
      env: { ...process.env, PORT, RT_PORT, RT_EMIT_PORT: String(3900 + Math.floor(Math.random() * 90)), NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let bootLog = ''
    launcher.stdout.on('data', (d) => { bootLog += d })
    launcher.stderr.on('data', (d) => { bootLog += d })

    let up = false
    let lastErr = ''
    for (let i = 0; i < 90; i++) {
      await sleep(2000)
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/api/auth`, { signal: AbortSignal.timeout(2000) })
        if (res.status > 0) { up = true; break } // any HTTP answer = server booted
      } catch (e) {
        lastErr = String(e && e.message)
      }
      if (launcher.exitCode !== null) break
    }
    check('real launcher BOOTED from the hazard path (server answers HTTP)', up, (up ? '' : `exit=${launcher.exitCode} last=${lastErr} log=${bootLog.slice(-300)}`))

    if (up) {
      // login with the credential that lives ONLY in the installer-created file:
      // a 200 proves the launcher opened THAT database, not a new one.
      let loginStatus = 0
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/api/auth`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'e2eadmin', password: 'e2e-pass-123' }),
          signal: AbortSignal.timeout(8000),
        })
        loginStatus = res.status
      } catch (e) {
        loginStatus = -1
      }
      check('login via the RUNNING server with the installer-seeded credential (200 = SAME database)', loginStatus === 200, `status=${loginStatus}`)

      // exactly ONE database file, no junk names anywhere
      const dbFiles = walk(APP).filter((f) => f.endsWith('.db') || f.endsWith('.db-journal'))
      check('the launcher created NO second database file (only the installer\'s custom.db)', dbFiles.every((f) => f === DB) && existsSync(DB), dbFiles.join(' | '))
      check('still no percent-encoded junk entries after the app ran', !scanPercents(TMP), scanPercents(TMP) || '')
    }
  } finally {
    if (launcher && launcher.exitCode === null) {
      launcher.kill('SIGTERM')
      await sleep(1500)
      if (launcher.exitCode === null) launcher.kill('SIGKILL')
    }
    try { rmSync(TMP, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

console.log(`\n== dburl-E2E assertions: ${passed} passed / ${failed} failed ==`)
if (failed > 0) {
  for (const f of failures) console.log(`  FAILED: ${f}`)
  process.exitCode = 1
}

/* ---------- helpers ---------- */
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
function walk(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}
function scanPercents(dir) {
  // any file/dir name containing a percent sign = an encoding artifact
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.includes('%')) return `percent-encoded entry: ${e.name}`
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      const sub = scanPercents(p)
      if (sub) return sub
    }
  }
  return null
}
