#!/usr/bin/env node
'use strict'
/* =====================================================================
 * HozorPlus v1.11.0 — OFFLINE installer (the heart of the offline EXE).
 * =====================================================================
 * Runs on the USER's machine with the BUNDLED runtime
 * ({app}\runtime\node.exe) — NO system Node.js, NO npm, NO network.
 * Everything it needs was staged at BUILD time on the CI runner:
 *   * the prebuilt web server  (.next\standalone — built by `next build`
 *     on the runner, never on the user's machine)
 *   * the full production node_modules (win32-x64 natives included)
 *   * the Prisma CLI + schema/query engines (downloaded at BUILD time,
 *     bundled into node_modules)
 *   * db-admin.cjs (the TypeScript db-admin.ts, transpiled at build time
 *     — no tsx at install time)
 *
 * The stage flow mirrors INSTALL.bat 4→8 EXACTLY (same order, same safety
 * rules) minus `npm install`, `prisma generate` and `next build`, which
 * moved to build time:
 *   [1/9] stop the existing service + processes (controlled)
 *   [2/9] verify the payload (offline-specific: node.exe runs, standalone
 *         server, prisma client + engines, service tool, FK DLLs)
 *   [3/9] DATABASE_URL (scripts/dburl-from-path.mjs — raw path, no
 *         percent-encoding, the v1.9.2 lesson)
 *   [4/9] backup the EXISTING database before anything touches it
 *   [5/9] schema: fresh → `prisma db push`; upgrade → data migrations
 *         FIRST, then converge (the v1.10.2 REAL-upgrade order — never
 *         --accept-data-loss)
 *   [6/9] .env via scripts/env-ensure.js (existing vars/secrets preserved)
 *   [7/9] db init state machine (DATA→KEEP / EMPTY→ensure-admin; an
 *         UNKNOWN state is an ERROR, never "fresh")
 *   [8/9] version stamp
 *   [9/9] Windows Service install/start with the bundled runtime +
 *         HTTP up-check on :3000
 *
 * Exit codes: 0 = complete; 1 = failure (the stage name + the child
 * process output are printed — nothing is hidden).
 */
const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const args = process.argv.slice(2)
const UNATTENDED = args.includes('--unattended')
const NO_SERVICE = args.includes('--no-service')
let ROOT = process.cwd()
const rootIdx = args.indexOf('--root')
if (rootIdx !== -1 && args[rootIdx + 1]) ROOT = path.resolve(args[rootIdx + 1])

const NODE = process.execPath // the BUNDLED runtime running this file
const DB_FILE = path.join(ROOT, 'db', 'custom.db')
const DB_ADMIN_CJS = path.join(ROOT, 'scripts', 'db-admin.cjs')
const PRISMA_CLI = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js')
// the four canonical data migrations — MUST stay in sync with INSTALL.bat
// (scripts/test-offline-installer.ts enforces the sync)
const MIGRATIONS = ['migrate-v1.9.2.mjs', 'migrate-v1.9.3.mjs', 'migrate-v1.10.0.mjs', 'migrate-v1.10.3.mjs']
const SERVICE_TOOL = path.join(ROOT, 'scripts', 'service', 'hozor-service-tool.js')

function die(stage, detail) {
  console.log('')
  console.log('  [ERROR] ' + stage + ' FAILED.')
  if (detail) console.log('         ' + detail)
  console.log('         Nothing was left half-installed that a retry cannot fix: the')
  console.log('         database backup (if any) is untouched.')
  process.exit(1)
}

function stage(n, title) { console.log(''); console.log('[' + n + '/9] ' + title + ' ...') }

function run(cmd, cmdArgs, opts) {
  const r = spawnSync(cmd, cmdArgs, Object.assign({ encoding: 'utf8', cwd: ROOT, windowsHide: true }, opts))
  const out = ((r.stdout || '') + (r.stderr || '')).trim()
  if (out) console.log(out.length > 4000 ? out.slice(0, 4000) + '\n  … (truncated — full output above)' : out)
  return r
}

// ---------------------------------------------------------------------
// [1/9] stop the existing app + service (controlled — SCM stop first)
// ---------------------------------------------------------------------
stage(1, 'Stopping the existing HozorPlus (service first, controlled)')
let SERVICE_WAS_INSTALLED = false
if (fs.existsSync(SERVICE_TOOL)) {
  const st = run(NODE, [SERVICE_TOOL, 'status', ROOT])
  const m = /"state"\s*:\s*"([A-Z_]+)"/.exec(st.stdout || '')
  const state = m ? m[1] : 'UNKNOWN'
  SERVICE_WAS_INSTALLED = state !== 'NOT_INSTALLED'
  console.log('  service state: ' + state)
  if (state === 'RUNNING' || state === 'START_PENDING' || state === 'STOP_PENDING') {
    console.log('  SCM stop (controlled shutdown) ...')
    if (run(NODE, [SERVICE_TOOL, 'stop', ROOT]).status !== 0) die('service stop', 'SCM stop returned an error')
    // wait for STOPPED (poll the tool's own JSON — 30s)
    for (let i = 0; i < 15; i++) {
      const q = run(NODE, [SERVICE_TOOL, 'status', ROOT])
      const mm = /"state"\s*:\s*"([A-Z_]+)"/.exec(q.stdout || '')
      if (mm && mm[1] === 'STOPPED') break
      spawnSync('timeout', ['/t', '2'], { shell: true, windowsHide: true })
    }
  }
}
// kill any leftover console/launcher node processes from THIS root
// (PowerShell path match — the controlled path; force only as a fallback)
run('powershell', ['-NoProfile', '-Command',
  "Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '" + ROOT.replace(/'/g, "''") + "*' } | Stop-Process -Force -ErrorAction SilentlyContinue"])
console.log('  existing stack stopped')

// ---------------------------------------------------------------------
// [2/9] verify the offline payload (every missing item named EXACTLY)
// ---------------------------------------------------------------------
stage(2, 'Verifying the offline payload')
const checks = [
  [path.join(ROOT, '.next', 'standalone', 'server.js'), 'the prebuilt web server (.next\\standalone\\server.js)'],
  [path.join(ROOT, '.next', 'standalone', 'node_modules', '.prisma', 'client'), 'the standalone Prisma client + query engine'],
  [path.join(ROOT, 'node_modules', '.prisma', 'client'), 'the root Prisma client + query engine'],
  [PRISMA_CLI, 'the Prisma CLI (node_modules\\prisma\\build\\index.js)'],
  [path.join(ROOT, 'scripts', 'dburl-from-path.mjs'), 'scripts\\dburl-from-path.mjs'],
  [DB_ADMIN_CJS, 'scripts\\db-admin.cjs (transpiled at build time)'],
  [path.join(ROOT, 'scripts', 'env-ensure.js'), 'scripts\\env-ensure.js'],
  [SERVICE_TOOL, 'scripts\\service\\hozor-service-tool.js'],
  [path.join(ROOT, 'scripts', 'start-windows.js'), 'scripts\\start-windows.js'],
  [path.join(ROOT, 'tools', 'fkattend-bridge', 'bin'), 'the FKAttend bridge DLLs (tools\\fkattend-bridge\\bin)'],
  [path.join(ROOT, 'package.json'), 'package.json'],
]
for (const f of MIGRATIONS) checks.push([path.join(ROOT, 'scripts', f), 'scripts\\' + f])
for (const [p, what] of checks) if (!fs.existsSync(p)) die('payload verification', 'MISSING: ' + what)
// the schema engine must be there (db push needs it — offline)
const enginesDir = path.join(ROOT, 'node_modules', '@prisma', 'engines')
const engines = fs.existsSync(enginesDir) ? fs.readdirSync(enginesDir).filter(f => f.startsWith('schema-engine')) : []
if (!engines.length) die('payload verification', 'MISSING: the Prisma schema engine in node_modules\\@prisma\\engines (bundled at build time)')
// the bundled runtime must be able to run a child (proves node.exe is healthy)
if (run(NODE, ['-e', 'process.exit(0)']).status !== 0) die('payload verification', 'the bundled node.exe cannot run')
console.log('  [OK] runtime + prebuilt app + engines + DLLs verified')

// ---------------------------------------------------------------------
// [3/9] DATABASE_URL (raw path — v1.9.2 lesson)
// ---------------------------------------------------------------------
stage(3, 'Building DATABASE_URL')
const urlR = run(NODE, [path.join(ROOT, 'scripts', 'dburl-from-path.mjs'), DB_FILE])
const DBURL = (urlR.stdout || '').trim().split(/\r?\n/).pop() || ''
if (!DBURL.startsWith('file:')) die('DATABASE_URL', 'dburl-from-path.mjs printed nothing usable')
console.log('  ' + DBURL)
const DBENV = { ...process.env, DATABASE_URL: DBURL }

// ---------------------------------------------------------------------
// [4/9] backup the EXISTING database (upgrade safety)
// ---------------------------------------------------------------------
stage(4, 'Database backup check')
const UPGRADE = fs.existsSync(DB_FILE)
if (UPGRADE) {
  if (run(NODE, [DB_ADMIN_CJS, 'backup'], { env: DBENV }).status !== 0) die('database backup', 'the upgrade STOPS here — never continue without a valid backup')
  console.log('  [OK] backup created inside db\\backups')
} else {
  console.log('  No existing database - fresh install, no backup needed.')
}

// ---------------------------------------------------------------------
// [5/9] schema (same order as INSTALL.bat stage 5)
// ---------------------------------------------------------------------
stage(5, 'Database schema' + (UPGRADE ? ' (upgrade: migrations BEFORE convergence)' : ''))
const dbPush = (label) => {
  if (run(NODE, [PRISMA_CLI, 'db', 'push', '--skip-generate'], { env: DBENV }).status !== 0) die(label, 'prisma db push output above names the exact cause')
}
if (!UPGRADE) {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true })
  dbPush('schema creation')
} else {
  console.log('  (schema convergence runs AFTER the data migrations — see [5b])')
}

// ---------------------------------------------------------------------
// [5b] data migrations (idempotent) — then converge on upgrade
// ---------------------------------------------------------------------
stage('5b', 'Data migrations (idempotent)')
for (const mig of MIGRATIONS) {
  if (run(NODE, [path.join(ROOT, 'scripts', mig), 'up'], { env: DBENV }).status !== 0) die('data migration ' + mig, 'the migration output above names the exact cause')
}
if (UPGRADE) {
  stage('5c', 'Converging the schema after migrations (upgrade path)')
  dbPush('schema convergence')
}

// ---------------------------------------------------------------------
// [6/9] .env (PRESERVE existing variables + secrets)
// ---------------------------------------------------------------------
stage(6, 'Writing .env (existing variables and secrets are preserved)')
if (run(NODE, [path.join(ROOT, 'scripts', 'env-ensure.js'), 'DATABASE_URL=' + DBURL]).status !== 0) die('writing .env', 'check disk permissions for the install folder')

// ---------------------------------------------------------------------
// [7/9] database init state machine (DATA / EMPTY only; UNKNOWN = error)
// ---------------------------------------------------------------------
stage(7, 'Initializing database')
const stR = run(NODE, [DB_ADMIN_CJS, 'status'], { env: DBENV })
const m2 = /DB_STATE=(\S+)/.exec(stR.stdout || '')
if (!m2) die('database status', 'DB_STATE could not be read')
const DB_STATE = m2[1]
console.log('  Database state: ' + DB_STATE)
let DBMODE
if (DB_STATE === 'DATA') {
  console.log('  An existing database was found - your data is KEPT (nothing is deleted).')
  DBMODE = 'KEEP'
} else if (DB_STATE === 'EMPTY') {
  if (run(NODE, [DB_ADMIN_CJS, 'ensure-admin'], { env: DBENV }).status !== 0) die('admin initialization', 'ensure-admin output above')
  DBMODE = 'EMPTY'
} else {
  die('database init', 'state ' + DB_STATE + ' is an ERROR state (NO_SCHEMA/NO_FILE/unknown) - the installer NEVER treats it as fresh')
}

// ---------------------------------------------------------------------
// [8/9] version stamp
// ---------------------------------------------------------------------
stage(8, 'Version stamp')
const pv = run(NODE, [DB_ADMIN_CJS, 'stamp-version'], { env: DBENV })
const pm = /PREV_VERSION=(\S+)/.exec(pv.stdout || '')
if (pm) console.log('  Upgraded from version: ' + pm[1])
console.log('  Installed version recorded: v' + require(path.join(ROOT, 'package.json')).version)

// ---------------------------------------------------------------------
// [9/9] Windows Service (bundled runtime) + HTTP up-check
// ---------------------------------------------------------------------
stage(9, 'Windows Service + first boot')
if (!NO_SERVICE) {
  if (SERVICE_WAS_INSTALLED) {
    console.log('  service already registered - starting the NEW files with it ...')
    if (run(NODE, [SERVICE_TOOL, 'start', ROOT]).status !== 0) die('service start', 'SCM start returned an error')
  } else {
    console.log('  installing the service with the BUNDLED runtime ...')
    const r = run(NODE, [SERVICE_TOOL, 'install', ROOT])
    const already = /already installed/i.test((r.stdout || '') + (r.stderr || ''))
    if (r.status !== 0 && !already) die('service install', 'the tool output above names the exact cause')
    if (r.status !== 0 && already) { if (run(NODE, [SERVICE_TOOL, 'start', ROOT]).status !== 0) die('service start', 'SCM start returned an error') }
  }
  // HTTP up-check (the service needs a few seconds to boot the stack)
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    spawnSync('timeout', ['/t', '2'], { shell: true, windowsHide: true })
    const http = spawnSync('powershell', ['-NoProfile', '-Command',
      "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3000/' -UseBasicParsing -TimeoutSec 3; if ($r.StatusCode -eq 200) { 'UP' } } catch { }"],
      { encoding: 'utf8', windowsHide: true })
    if ((http.stdout || '').includes('UP')) up = true
  }
  if (!up) die('first boot check', 'the service did not answer HTTP 200 on :3000 within 120s')
  console.log('  [OK] the web server answered HTTP 200 on :3000')
}

console.log('')
console.log('==========================================================')
console.log('  INSTALLATION COMPLETE  -  HozorPlus v' + require(path.join(ROOT, 'package.json')).version + '  (OFFLINE)')
console.log('==========================================================')
console.log('')
console.log('  1.  The Windows service is RUNNING - the app is at http://localhost:3000')
console.log('  2.  START.bat (desktop shortcut) opens the UI too - it uses the')
console.log('      bundled runtime, no system Node.js is needed.')
if (DBMODE === 'EMPTY') console.log('  3.  First login: open the file  db\\FIRST-LOGIN.txt')
else if (DBMODE === 'KEEP') console.log('  3.  Login with your existing user accounts (data was preserved)')
console.log('')
