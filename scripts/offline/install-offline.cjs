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
 *   * scripts\lib\dburl.cjs (the transitive dependency of dburl-from-path
 *     and start-windows — the v1.11.0 fresh-install hotfix)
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
 * LOGGING: every line is ALSO appended to {app}\logs\install-offline.log so
 * a failure on the user's machine is always reviewable (runhidden hides the
 * console) and CI can print the exact stage that failed.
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
// v1.12.0: the port is chosen in the installer wizard (offline.iss) and
// persisted to .env so the Windows Service — which does not inherit the
// user's environment — keeps using it after a reboot.
const portIdx = args.indexOf('--port')
const PORT_RAW = portIdx !== -1 ? String(args[portIdx + 1] || '') : ''
const PORT = /^\d{1,5}$/.test(PORT_RAW) ? Number(PORT_RAW) : 3000
const RT_PORT = PORT + 3
// v1.12.0: LAN access (inbound firewall rules) is a wizard task; default ON
const lanIdx = args.indexOf('--lan')
const LAN = lanIdx === -1 ? true : String(args[lanIdx + 1]) !== '0'
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65532) {
  console.error('[ERROR] invalid --port "' + PORT_RAW + '" (must be 1..65532 — the realtime port is port+3)')
  process.exit(65) // matches the installer's "invalid port" exit code
}

const NODE = process.execPath // the BUNDLED runtime running this file
const DB_FILE = path.join(ROOT, 'db', 'custom.db')
const DB_ADMIN_CJS = path.join(ROOT, 'scripts', 'db-admin.cjs')
const PRISMA_CLI = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js')
// the four canonical data migrations — MUST stay in sync with INSTALL.bat
// (scripts/test-offline-installer.ts enforces the sync)
const MIGRATIONS = ['migrate-v1.9.2.mjs', 'migrate-v1.9.3.mjs', 'migrate-v1.10.0.mjs', 'migrate-v1.10.3.mjs']
const SERVICE_TOOL = path.join(ROOT, 'scripts', 'service', 'hozor-service-tool.js')
const SERVICE_KEY = 'hozorplus.exe' // the REAL SCM key (Get-Service matches the display name; sc.exe does NOT)

// ------------------------------------------------------------- the log tee
// Everything we print also lands in {app}\logs\install-offline.log. The
// console is hidden under Inno runhidden — the log file is the ONLY way a
// real user (or CI) can see why an install stopped.
const LOG_DIR = path.join(ROOT, 'logs')
const LOG_FILE = path.join(LOG_DIR, 'install-offline.log')
fs.mkdirSync(LOG_DIR, { recursive: true })
fs.appendFileSync(LOG_FILE, '\n===== install-offline ' + new Date().toISOString() + ' =====\n'
  + '  node=' + process.version + ' exec=' + process.execPath + ' pid=' + process.pid + '\n'
  + '  root=' + ROOT + ' argv=' + JSON.stringify(args) + '\n')
function say(text) {
  console.log(text)
  try { fs.appendFileSync(LOG_FILE, text + '\n') } catch { /* best effort */ }
}
function die(stage, detail) {
  say('')
  say('  [ERROR] ' + stage + ' FAILED.')
  if (detail) say('         ' + detail)
  say('         Nothing was left half-installed that a retry cannot fix: the')
  say('         database backup (if any) is untouched.')
  say('         Full log: ' + LOG_FILE)
  process.exit(1)
}
function stage(n, title) { say(''); say('[' + n + '/9] ' + title + ' ...') }

// ------------------------------------------------------------- helpers
// HARD CEILING on every child process: a wedged child (observed with the
// async node-windows install chain) must die loudly with the stage named,
// never hang the whole setup (run #9 hung 2 CI jobs for ~2h). Individual
// callers may pass a shorter timeout via opts.
const CHILD_TIMEOUT_MS = 20 * 60 * 1000
function sleep(ms) {
  // no external `timeout.exe` (a PATH dependency the offline context must
  // never rely on) — a synchronous in-process wait instead
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
function run(cmd, cmdArgs, opts) {
  const r = spawnSync(cmd, cmdArgs, Object.assign({ encoding: 'utf8', cwd: ROOT, windowsHide: true, timeout: CHILD_TIMEOUT_MS }, opts))
  if (r.error) {
    const what = r.error.code === 'ETIMEDOUT'
      ? 'TIMED OUT after ' + Math.round((opts && opts.timeout ? opts.timeout : CHILD_TIMEOUT_MS) / 1000) + 's (killed)'
      : r.error.code + ' (' + String(r.error.message || '').split('\n')[0] + ')'
    say('  [spawn] ' + path.basename(String(cmd)) + ' -> ' + what)
  }
  const out = ((r.stdout || '') + (r.stderr || '')).trim()
  if (out) say(out.length > 4000 ? out.slice(0, 4000) + '\n  … (truncated — full output above)' : out)
  return r
}
// absolute, PATH-independent helper binaries (the offline context runs with
// a sanitized PATH in CI; a real machine may have PS off PATH as well)
function sys(exe) { return path.join(process.env.SystemRoot || 'C:\\Windows', exe) }
function powershell() { return sys('System32\\WindowsPowerShell\\v1.0\\powershell.exe') }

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
  say('  service state: ' + state)
  if (state === 'RUNNING' || state === 'START_PENDING' || state === 'STOP_PENDING') {
    say('  SCM stop (controlled shutdown) ...')
    if (run(NODE, [SERVICE_TOOL, 'stop', ROOT]).status !== 0) die('service stop', 'SCM stop returned an error')
    // wait for STOPPED (poll the tool's own JSON — 30s)
    for (let i = 0; i < 15; i++) {
      const q = run(NODE, [SERVICE_TOOL, 'status', ROOT])
      const mm = /"state"\s*:\s*"([A-Z_]+)"/.exec(q.stdout || '')
      if (mm && mm[1] === 'STOPPED') break
      sleep(2000)
    }
  }
}
// kill any leftover console/launcher node processes from THIS root
// (PowerShell path match — the controlled path; force only as a fallback;
// ABSOLUTE powershell.exe: a bare 'powershell' is a PATH lookup)
//
// !!! NEVER match the installer chain itself !!! This very process IS
// {root}\runtime\node.exe — a root-only path filter would match it and the
// sweep would Stop-Process its OWN parent (run #10: the chain died silently
// between stage 1 and stage 2 on BOTH CI jobs — no [ERROR], the log just
// stopped — while the setup still exited 0). The sweep must exclude
// process.pid (the chain) explicitly. Sequential children spawned later
// (service tool, prisma, db-admin) are spawnSync — they are never alive at
// sweep time, so excluding the single pid is exact.
const PS = powershell()
if (fs.existsSync(PS)) {
  say('  sweeping for leftover node processes of this root (self pid ' + process.pid + ' excluded) ...')
  run(PS, ['-NoProfile', '-Command',
    "Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne " + process.pid + " -and $_.Path -like '" + ROOT.replace(/'/g, "''") + "*' } | Stop-Process -Force -ErrorAction SilentlyContinue"])
  say('  sweep done')
} else {
  say('  (powershell.exe not found at the system location — skipping the leftover-process sweep)')
}
say('  existing stack stopped')

// ---------------------------------------------------------------------
// [2/9] verify the offline payload (every missing item named EXACTLY)
// ---------------------------------------------------------------------
stage(2, 'Verifying the offline payload')
const checks = [
  [path.join(ROOT, '.next', 'standalone', 'server.js'), 'the prebuilt web server (.next\\standalone\\server.js)'],
  [path.join(ROOT, '.next', 'standalone', 'node_modules', '.prisma', 'client'), 'the standalone Prisma client + query engine'],
  [path.join(ROOT, 'node_modules', '.prisma', 'client'), 'the root Prisma client + query engine'],
  [PRISMA_CLI, 'the Prisma CLI (node_modules\\prisma\\build\\index.js)'],
  [path.join(ROOT, 'scripts', 'lib', 'dburl.cjs'), 'scripts\\lib\\dburl.cjs (the shared DATABASE_URL builder)'],
  [path.join(ROOT, 'scripts', 'lib', 'envfile.cjs'), 'scripts\\lib\\envfile.cjs (the shared .env reader/writer — v1.12.0 port config)'],
  [path.join(ROOT, 'scripts', 'env-set.js'), 'scripts\\env-set.js (writes PORT/RT_PORT into .env)'],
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
say('  [OK] runtime + prebuilt app + engines + DLLs verified')

// ---------------------------------------------------------------------
// [3/9] DATABASE_URL (raw path — v1.9.2 lesson)
// ---------------------------------------------------------------------
stage(3, 'Building DATABASE_URL')
const urlR = run(NODE, [path.join(ROOT, 'scripts', 'dburl-from-path.mjs'), DB_FILE])
const DBURL = (urlR.stdout || '').trim().split(/\r?\n/).pop() || ''
if (!DBURL.startsWith('file:')) die('DATABASE_URL', 'dburl-from-path.mjs printed nothing usable')
say('  ' + DBURL)
const DBENV = { ...process.env, DATABASE_URL: DBURL }

// ---------------------------------------------------------------------
// [4/9] backup the EXISTING database (upgrade safety)
// ---------------------------------------------------------------------
stage(4, 'Database backup check')
const UPGRADE = fs.existsSync(DB_FILE)
if (UPGRADE) {
  if (run(NODE, [DB_ADMIN_CJS, 'backup'], { env: DBENV }).status !== 0) die('database backup', 'the upgrade STOPS here — never continue without a valid backup')
  say('  [OK] backup created inside db\\backups')
} else {
  say('  No existing database - fresh install, no backup needed.')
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
  say('  (schema convergence runs AFTER the data migrations — see [5b])')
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
// v1.12.0: the port is durable configuration — the launchers (console AND the
// Windows Service) read .env at boot, so a port chosen in the wizard survives
// reboots and is the SAME value Settings → Network later edits. PORT alone
// would leave the realtime port at the old default, so both are written.
if (run(NODE, [path.join(ROOT, 'scripts', 'env-set.js'), 'PORT=' + PORT, 'RT_PORT=' + RT_PORT]).status !== 0) {
  die('writing .env', 'env-set.js could not persist PORT/RT_PORT')
}

// ---------------------------------------------------------------------
// [7/9] database init state machine (DATA / EMPTY only; UNKNOWN = error)
// ---------------------------------------------------------------------
stage(7, 'Initializing database')
const stR = run(NODE, [DB_ADMIN_CJS, 'status'], { env: DBENV })
const m2 = /DB_STATE=(\S+)/.exec(stR.stdout || '')
if (!m2) die('database status', 'DB_STATE could not be read')
const DB_STATE = m2[1]
say('  Database state: ' + DB_STATE)
let DBMODE
if (DB_STATE === 'DATA') {
  say('  An existing database was found - your data is KEPT (nothing is deleted).')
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
if (pm) say('  Upgraded from version: ' + pm[1])
say('  Installed version recorded: v' + require(path.join(ROOT, 'package.json')).version)

// ---------------------------------------------------------------------
// [9/9] Windows Service (bundled runtime) + HTTP up-check
// ---------------------------------------------------------------------
stage(9, 'Windows Service + first boot')
// the service must run under the BUNDLED runtime ({app}\runtime\node.exe).
// An existing service registered by an OLDER (online) install points at
// whatever node installed it back then — if that Node.js is later removed,
// the service breaks. An offline upgrade RE-REGISTERS the service with the
// bundled runtime (the service is stateless; files/db are untouched).
const serviceRunsBundledRuntime = () => {
  // The service binary is the WinSW WRAPPER (scripts\service\daemon\
  // hozorplus.exe) — the NODE it spawns lives in the WinSW XML's
  // <executable> element next to it, NOT in the SCM binPath. An older
  // (online) install registered the runner/user's node.exe there; the
  // bundled runtime must replace it (§2: the service uses the internal
  // runtime).
  const daemonDir = path.join(ROOT, 'scripts', 'service', 'daemon')
  let xml = ''
  try {
    for (const f of fs.readdirSync(daemonDir)) {
      if (f.toLowerCase().endsWith('.xml')) {
        try { xml += fs.readFileSync(path.join(daemonDir, f), 'utf8') } catch { /* unreadable */ }
      }
    }
  } catch { /* daemon dir missing -> not registered with the wrapper config */ }
  const bundled = xml.toLowerCase().includes(path.join(ROOT, 'runtime').toLowerCase())
  say('  service wrapper config: ' + (xml
    ? (/&lt;executable&gt;([^&]+)&lt;/.exec(xml) || /<executable>([^<]+)</.exec(xml) || [])[1] || '(executable element not parsed)'
    : '(no WinSW XML found — fresh or cleaned)'))
  return bundled
}
if (!NO_SERVICE) {
  if (SERVICE_WAS_INSTALLED) {
    if (serviceRunsBundledRuntime()) {
      say('  service already registered with the bundled runtime - starting the NEW files with it ...')
      if (run(NODE, [SERVICE_TOOL, 'start', ROOT]).status !== 0) die('service start', 'SCM start returned an error')
    } else {
      say('  service exists but does NOT use the bundled runtime - re-registering it with {app}\\runtime\\node.exe ...')
      if (run(NODE, [SERVICE_TOOL, 'uninstall', ROOT]).status !== 0) die('service re-register (uninstall)', 'the old service could not be removed')
      sleep(2000)
      const r = run(NODE, [SERVICE_TOOL, 'install', ROOT])
      if (r.status !== 0) die('service re-register (install)', 'the tool output above names the exact cause')
    }
  } else {
    say('  installing the service with the BUNDLED runtime ...')
    const r = run(NODE, [SERVICE_TOOL, 'install', ROOT])
    const already = /already installed/i.test((r.stdout || '') + (r.stderr || ''))
    if (r.status !== 0 && !already) die('service install', 'the tool output above names the exact cause')
    if (r.status !== 0 && already) { if (run(NODE, [SERVICE_TOOL, 'start', ROOT]).status !== 0) die('service start', 'SCM start returned an error') }
  }
  // HTTP up-check through the BUNDLED runtime itself (no PowerShell/PATH
  // dependency): a node one-liner against the loopback listener on the port
  // the wizard chose (v1.12.0 — was hard-coded to 3000)
  const HTTP_PROBE = "require('http').get('http://127.0.0.1:" + PORT + "/', function (r) { console.log(r.statusCode); process.exit(0) }).on('error', function () { process.exit(1) })"
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    sleep(2000)
    const http = run(NODE, ['-e', HTTP_PROBE], { timeout: 5000 })
    if ((http.stdout || '').trim() === '200') up = true
  }
  if (!up) die('first boot check', 'the service did not answer HTTP 200 on :' + PORT + ' within 120s')
  say('  [OK] the web server answered HTTP 200 on :' + PORT)
}

// ---------------------------------------------------------------------
// [9b] LAN access — inbound firewall rules (v1.12.0)
// ---------------------------------------------------------------------
// The app already binds 0.0.0.0; Windows Firewall is the only thing between a
// co-worker's browser and this server. Two inbound TCP rules: the web port and
// the realtime (socket.io) port, which the browser opens directly.
// PowerShell objects (not netsh text — netsh output is LOCALIZED, a Persian
// Windows would break any regex) and the ABSOLUTE powershell path: the
// offline context never relies on PATH.
stage('9b', 'Windows Firewall (LAN access)')
if (!LAN) {
  say('  LAN access was NOT selected in the wizard - no firewall rule created.')
  say('  (it can be enabled later from Settings > Network)')
} else {
  const psExe = powershell()
  if (!fs.existsSync(psExe)) {
    say('  powershell.exe not found - firewall rules NOT created (enable LAN access later from Settings > Network)')
  } else {
    const fwScript = [
      "$ErrorActionPreference='Stop'",
      "Get-NetFirewallRule -DisplayName 'HozorPlus*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue",
      "New-NetFirewallRule -DisplayName 'HozorPlus Web' -Direction Inbound -Protocol TCP -LocalPort " + PORT + " -Action Allow -Profile Any | Out-Null",
      "New-NetFirewallRule -DisplayName 'HozorPlus Realtime' -Direction Inbound -Protocol TCP -LocalPort " + RT_PORT + " -Action Allow -Profile Any | Out-Null",
      "'OK'",
    ].join('; ')
    const fw = run(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', fwScript], { timeout: 90_000 })
    if (fw.status === 0 && /\bOK\b/.test((fw.stdout || '') + (fw.stderr || ''))) {
      say('  [OK] inbound TCP ' + PORT + ' (web) + ' + RT_PORT + ' (realtime) allowed for every profile')
    } else {
      // NEVER fatal: a hardened/domain policy may forbid touching the
      // firewall, and the app still works on this machine. The user is told
      // exactly what to do instead of the installer failing at the last step.
      say('  [WARN] could not create the firewall rules - the app still works on THIS machine.')
      say('         To allow LAN access later: Settings > Network (run as administrator) or')
      say('         New-NetFirewallRule -DisplayName "HozorPlus Web" -Direction Inbound -Protocol TCP -LocalPort ' + PORT)
    }
  }
}

say('')
say('==========================================================')
say('  INSTALLATION COMPLETE  -  HozorPlus v' + require(path.join(ROOT, 'package.json')).version + '  (OFFLINE)')
say('==========================================================')
say('')
say('  1.  The Windows service is RUNNING - the app is at http://localhost:' + PORT)
say('      LAN (other computers): use THIS server\'s IP address with port ' + PORT + '  (firewall rule ' + (LAN ? 'created' : 'NOT created') + ')')
say('  2.  START.bat (desktop shortcut) opens the UI too - it uses the')
say('      bundled runtime, no system Node.js is needed.')
if (DBMODE === 'EMPTY') say('  3.  First login: open the file  db\\FIRST-LOGIN.txt')
else if (DBMODE === 'KEEP') say('  3.  Login with your existing user accounts (data was preserved)')
say('')
