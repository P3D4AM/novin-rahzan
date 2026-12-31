#!/usr/bin/env npx tsx
/**
 * Structural suite for the OFFLINE installer (v1.11.0).
 * =====================================================================
 * Pins the offline pipeline's discipline on every platform (runs in CI):
 *   1. scripts/offline/install-offline.cjs exists, is valid CJS and NEVER
 *      touches the network (no npm/npx/winget/curl/Invoke-WebRequest
 *      download commands, no `--accept-data-loss`)
 *   2. its data-migration list is EXACTLY INSTALL.bat's list (a new
 *      migration in one file without the other = a failed check)
 *   3. installer/offline.iss: same AppId as the online installer
 *      (in-place upgrade), runs install-offline.cjs with runtime\node.exe
 *      (never a PATH node), preserves db/ and .env on uninstall
 *   4. START.bat prefers the bundled runtime, falls back to PATH node
 *      (the online/source flow is unchanged)
 *   5. package-lock.json exists (the offline build's `npm ci` truth)
 *   6. the payload include-list in the builder covers the files
 *      install-offline.cjs checks at runtime
 */
import { readFileSync, existsSync } from 'fs'
import { execFileSync } from 'child_process'
import path from 'path'

const ROOT = path.resolve(__dirname, '..')
let passed = 0
let failed = 0
function check(name: boolean | string, ok: boolean) {
  if (ok) { passed++; console.log(`  ✓ ${name}`) } else { failed++; console.log(`  ✗ ${name}`) }
}
function must(file: string): string {
  const p = path.join(ROOT, file)
  if (!existsSync(p)) { failed++; console.log(`  ✗ MISSING FILE: ${file}`); return '' }
  return readFileSync(p, 'utf8')
}

console.log('— offline installer: structure —')

// 1. install-offline.cjs: valid CJS + no network commands + safety
const cjs = must('scripts/offline/install-offline.cjs')
check('install-offline.cjs exists', cjs !== '')
if (cjs) {
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'scripts/offline/install-offline.cjs')], { stdio: 'pipe' })
  check('install-offline.cjs parses (node --check)', true)
  // scan EXECUTABLE code only: comments (where we explain what we DON'T do)
  // must not false-positive the network-command scan
  const code = cjs
    .replace(/\/\*[\s\S]*?\*\//g, ' ')   // block comments
    .replace(/(^|\s)\/\/[^\n]*/g, ' ')     // line comments
  const banned = [/\bnpm\s+(install|ci)\b/, /\bnpx\s+/, /\bwinget\b/, /\bcurl\b/,
    /Invoke-RestMethod/, /--accept-data-loss/]
  for (const re of banned) check(`install-offline.cjs code has no network/install command (${re})`, !re.test(code))
  // any URL must be loopback; Invoke-WebRequest is allowed ONLY for 127.0.0.1
  check('install-offline.cjs has no external URL', !/https?:\/\/(?!127\.0\.0\.1|localhost)/.test(code))
  const localIWR = /Invoke-WebRequest[\s\S]{0,120}/g
  let m: RegExpExecArray | null
  let iwrOk = true
  while ((m = localIWR.exec(code)) !== null) if (!/127\.0\.0\.1|localhost/.test(m[0])) iwrOk = false
  check('Invoke-WebRequest is used ONLY against loopback', iwrOk)
  check('install-offline.cjs uses process.execPath (the bundled runtime)', code.includes('process.execPath'))
  // v1.11.0 run-#10 regression pin: the leftover-process sweep matches node
  // processes by path-under-ROOT — but the chain ITSELF is
  // {root}\runtime\node.exe, so the sweep MUST exclude its own pid or it
  // kills itself silently (no [ERROR]; the log just stops mid-stage-1 and
  // the setup still exits 0 — it took a full CI forensics round to find it)
  check('install-offline.cjs sweep EXCLUDES its own pid (no self-kill)',
    /\$_\.Id -ne " \+ process\.pid/.test(cjs) && /sweeping for leftover node processes/.test(cjs))
  // v1.11.0 hotfix regression pin: dburl-from-path.mjs imports ./lib/dburl.cjs
  // — the payload verification must check the TRANSITIVE dependency too, or
  // a fresh install dies at stage 3 with ERR_MODULE_NOT_FOUND (no database)
  check('install-offline.cjs verifies scripts\\lib\\dburl.cjs (the transitive dep)', /dburl\.cjs/.test(code) && /'scripts',\s*'lib',\s*'dburl\.cjs'/.test(cjs))
  check('install-offline.cjs tees its output to logs\\install-offline.log', /install-offline\.log/.test(cjs))
  // the backup runs through the DB_ADMIN_CJS helper with the 'backup' arg
  check('install-offline.cjs backs up before an upgrade', /DB_ADMIN_CJS, 'backup'/.test(code))
  check('install-offline.cjs refuses an unknown DB state', /DB_STATE|is an ERROR state/.test(code))
}

// 2. the migration list must be IDENTICAL to INSTALL.bat's
const bat = must('INSTALL.bat')
if (cjs && bat) {
  const batMigs = [...bat.matchAll(/node scripts\\(migrate-v[0-9.]+\.mjs) up/g)].map(m => m[1]).sort()
  const cjsMigsMatch = /const MIGRATIONS = \[([^\]]+)\]/.exec(cjs)
  const cjsMigs = cjsMigsMatch ? cjsMigsMatch[1].split(',').map(s => s.trim().replace(/['"]/g, '')).filter(Boolean).sort() : []
  check(`migration lists match INSTALL.bat (${batMigs.join(', ')})`, JSON.stringify(batMigs) === JSON.stringify(cjsMigs) && batMigs.length > 0)
}

// 3. offline.iss discipline
const iss = must('installer/offline.iss')
const onlineIss = must('installer/hozorplus.iss')
if (iss && onlineIss) {
  // the AppId is set via a #define in BOTH iss files
  const appId = (s: string) => /#define\s+AppId\s+"(\{\{[^"]+\})"/.exec(s)?.[1]
  check('offline.iss AppId === online AppId (in-place upgrade)', appId(iss) === appId(onlineIss) && !!appId(iss))
  check('offline.iss runs install-offline.cjs via the bundled runtime\\node.exe',
    iss.includes('runtime\\node.exe') && iss.includes('install-offline.cjs'))
  check('offline.iss never invokes a PATH node (no bare `node` for the app)',
    !/Parameters: "[^"]*\bnode\b/.test(iss))
  check('offline.iss preserves db\\ on uninstall (uninsneveruninstall)', iss.includes('uninsneveruninstall'))
  check('offline.iss output name is the Offline-Setup convention', /Windows-Offline-Setup/.test(iss))
  check('offline.iss stops the service BEFORE copying files (ssInstall)', /ssInstall/.test(iss) && /sc\.exe.*stop HozorPlus/.test(iss.replace(/'/g, "'")))
  // v1.11.0 hotfix: Get-Service matches the DISPLAY name but sc.exe does
  // NOT — stopping by the display name stopped NOTHING. The REAL SCM key
  // (verified with `sc getkeyname`) is 'hozorplus.exe'.
  check('offline.iss stops the service by the REAL SCM key (hozorplus.exe)', /sc\.exe',\s*'stop '\s*\+\s*SvcKey/.test(iss) || /'stop hozorplus\.exe'/.test(iss) || /SvcKey = 'hozorplus\.exe'/.test(iss))
  // §7 (data safety): an installer-chain failure must STOP the install —
  // [Run] exit codes are IGNORED by Inno, so the chain must run from [Code]
  // (ssPostInstall) and FAIL the setup exit code when the child exits
  // non-zero
  check('offline.iss runs the chain in [Code] ssPostInstall (not the blind [Run])', /ssPostInstall/.test(iss) && /RunOfflineInstallerChain/.test(iss) && !/\[Run\]/.test(iss))
  // §7 v1.11.0 run-#10 lesson: Abort in ssPostInstall does NOT fail the
  // setup exit code (observed: chain killed mid-run, Abort ran, setup
  // exited 0 — silent fake success). The chain failure must FAIL the
  // setup exit code via the GetCustomSetupExitCode event (Inno docs:
  // called when Setup runs to completion; a non-zero return becomes the
  // setup exit code).
  check('offline.iss fails the setup exit code via GetCustomSetupExitCode (§7, run #10)',
    /function GetCustomSetupExitCode: Integer;/.test(iss) &&
    (iss.match(/ChainFailed := True/g) || []).length >= 2 &&
    /Result := ChainExitCode/.test(iss))
  check('offline.iss chain-failure branch does NOT rely on ssPostInstall Abort (exit-0 hole)',
    !/ResultCode <> 0[\s\S]{0,1200}Abort;/.test(iss))
}

// 4. START.bat: bundled runtime preferred, PATH fallback (online unchanged)
const startBat = must('START.bat')
if (startBat) {
  check('START.bat prefers runtime\\node.exe when present', /if exist "runtime\\node\.exe"/.test(startBat))
  check('START.bat still falls back to the system node', /set "NODE_EXE=node"/.test(startBat))
}

// 5. the lockfile is the offline build's truth
check('package-lock.json exists (npm ci truth)', existsSync(path.join(ROOT, 'package-lock.json')))

// 6. the builder's include-list covers what install-offline verifies
const builder = must('scripts/offline/build-offline-installer.ps1')
if (builder && cjs) {
  const runtimeFiles = ['start-windows.js', 'dburl-from-path.mjs', 'env-ensure.js', 'db-admin.cjs',
    'hozor-service-tool.js', 'hozor-service-entry.js', 'single-instance.cjs', 'install-offline.cjs']
  for (const f of runtimeFiles) check(`builder stages ${f}`, builder.includes(f))
  // v1.11.0 hotfix regression pin: scripts\lib\dburl.cjs is a TRANSITIVE
  // dependency of dburl-from-path.mjs AND start-windows.js — it was missing
  // from the staged payload and a FRESH offline install died at stage 3
  check('builder stages scripts\\lib\\dburl.cjs (the v1.11.0 fresh-install hotfix)', /lib\\dburl\.cjs/.test(builder) && /scripts\\lib/.test(builder))
  check('builder SMOKE-runs the staged dburl-from-path.mjs (import-complete)', /dburl-from-path\.mjs/.test(builder) && /smoke/i.test(builder))
  check('builder bundles the node runtime (node.exe)', /node\.exe/.test(builder))
  check('builder runs npm ci (never on the user machine)', /npm ci/.test(builder))
  check('builder runs next build at BUILD time', /build-with-lock\.js/.test(builder))
  check('builder prunes to production deps', /npm prune --omit=dev/.test(builder))
  check('builder transpiles db-admin.ts to .cjs', /db-admin\.cjs/.test(builder) && /esbuild/.test(builder))
}

console.log('────────────────────────────────────────────────────')
// 7. CI itself must catch a silently-dead chain (run #10: the chain was
// killed mid-run — NO [ERROR] was ever written; the log just stopped. The
// log review must demand the chain's completion marker, not merely the
// absence of [ERROR], or a silent death passes as "completed")
const offlineWf = must('.github/workflows/offline-installer.yml')
if (offlineWf) {
  const markers = (offlineWf.match(/INSTALLATION COMPLETE/g) || []).length
  check('CI log review requires the completion marker (both install + upgrade)', markers >= 2)
  check('CI log review still fails on a recorded [ERROR]',
    (offlineWf.match(/Pattern '\[ERROR\]'/g) || []).length >= 2)
}

console.log('────────────────────────────────────────────────────')
// 8. v1.12.0 — the configurable port + LAN access + restore
// =====================================================================
// Three features shipped together and every one of them has a way to break
// SILENTLY (a staged file nobody verifies, a port nobody writes, a marker
// nobody applies). These pins keep the whole chain honest.
console.log('— v1.12.0: port / LAN / restore —')

// 8a. the shared .env module is the ONE implementation (no drift)
const envfile = must('scripts/lib/envfile.cjs')
if (envfile) {
  check('envfile.cjs exists (the shared .env reader/writer)', envfile !== '')
  check('envfile.cjs writes ATOMICALLY (tmp + rename)', /\.tmp/.test(envfile) && /renameSync/.test(envfile))
  check('envfile.cjs collapses duplicate keys', /collapse duplicates/i.test(envfile) || /if \(!written\)/.test(envfile))
  check('envfile.cjs validates the port (toPort)', /function toPort/.test(envfile) && /65535/.test(envfile))
}

// 8a'. the CLI writer: a missing --env must NOT swallow the first KEY=VALUE
// (regression: `env-set.js PORT=3000` without --env silently dropped PORT and
// wrote only RT_PORT — caught by the local end-to-end smoke)
const envSet = must('scripts/env-set.js')
if (envSet) {
  check('env-set.js keeps argv[0] when --env is absent', /!\(envIdx !== -1 && i === envIdx \+ 1\)/.test(envSet))
  check('env-set.js supports --get (the settings API reads through it)', /--get/.test(envSet))
  check('env-set.js never prints keys it was not asked for', /Other keys are never printed|--get/.test(envSet))
}

// 8b. BOTH launchers resolve the port from .env — the Windows Service does not
// inherit the user's environment, so .env is the only durable place
for (const f of ['scripts/start-windows.js', 'scripts/service/hozor-service-entry.js']) {
  const src = must(f)
  check(`${f} requires the shared envfile module`, /envfile\.cjs/.test(src))
  check(`${f} resolves PORT from .env (not only from process.env)`, /fileEnv\.PORT/.test(src))
  check(`${f} derives the realtime port from the web port (+3)`, /Number\(port\) \+ 3/.test(src))
}

// 8c. the offline chain: --port → .env, firewall rules, up-check on THAT port
if (cjs) {
  check('install-offline.cjs accepts --port', /--port/.test(cjs))
  check('install-offline.cjs accepts --lan', /--lan/.test(cjs))
  check('install-offline.cjs rejects an out-of-range port (exit 65)', /65532/.test(cjs) && /process\.exit\(65\)/.test(cjs))
  check('install-offline.cjs persists PORT + RT_PORT via env-set.js', /env-set\.js'/.test(cjs) && /PORT=' \+ PORT/.test(cjs) && /RT_PORT=' \+ RT_PORT/.test(cjs))
  check('install-offline.cjs verifies scripts\\lib\\envfile.cjs in the payload', /'envfile\.cjs'/.test(cjs))
  check('install-offline.cjs verifies scripts\\env-set.js in the payload', /'env-set\.js'/.test(cjs))
  check('install-offline.cjs probes HTTP on the CHOSEN port (not hard-coded 3000)', /127\.0\.0\.1:" \+ PORT/.test(cjs) && !/process\.env\.PORT \|\| '3000'/.test(cjs))
  check('install-offline.cjs creates BOTH inbound firewall rules', /HozorPlus Web/.test(cjs) && /HozorPlus Realtime/.test(cjs))
  check('install-offline.cjs firewall step is NON-FATAL (never blocks a local install)', /\[WARN\] could not create the firewall rules/.test(cjs))
  check('install-offline.cjs uses PowerShell objects for the firewall (netsh text is localized)', /NetFirewallRule/.test(cjs) && !/\bnetsh\b/.test(cjs.replace(/\/\/[^\n]*/g, '')))
}

// 8d. the installer wizard: a port page, validated, overridable, passed down
const offlineIss = must('installer/offline.iss')
if (offlineIss) {
  check('offline.iss has a port input page', /CreateInputQueryPage/.test(offlineIss) && /PortCaption/.test(offlineIss))
  check('offline.iss validates the port before leaving the page', /function NextButtonClick/.test(offlineIss) && /PortIsValid/.test(offlineIss))
  check('offline.iss re-validates the port in [Code] (the UI is not a trust boundary)', /ChainExitCode := 65/.test(offlineIss))
  check('offline.iss supports /PORT= for unattended installs', /\{param:PORT\|\}/.test(offlineIss))
  check('offline.iss passes --port to the offline chain', /--port/.test(offlineIss))
  check('offline.iss has the LAN-access task and passes --lan', /lanaccess/.test(offlineIss) && /--lan 1/.test(offlineIss))
}
const onlineIssSrc = must('installer/hozorplus.iss')
if (onlineIssSrc) {
  check('online .iss has the same port page', /CreateInputQueryPage/.test(onlineIssSrc) && /PortCaption/.test(onlineIssSrc))
  check('online .iss passes /PORT= and /LAN= to INSTALL.bat', /\/PORT=\{code:GetSetupPort\}/.test(onlineIssSrc) && /\/LAN=\{code:GetLanFlag\}/.test(onlineIssSrc))
}
const installBat = must('INSTALL.bat')
if (installBat) {
  check('INSTALL.bat parses /PORT= and /LAN=', /\/PORT=/.test(installBat) && /\/LAN=/.test(installBat))
  // v1.12.0 CI lesson 1: an UNGUARDED `pause` on an unattended/hidden console
  // waits forever (one job burned 70 minutes with zero output). Every pause in
  // this file must be gated on UNATTENDED being unset.
  const barePauses = installBat.split(/\r?\n/).filter((l) => /^\s*pause\s*$/.test(l))
  check('INSTALL.bat has NO unguarded pause (an unattended hang)', barePauses.length === 0)
  // v1.12.0 CI lesson 2: the batch must stay pure ASCII — cmd reads it in the
  // OEM codepage and one non-ASCII byte corrupts everything after it.
  check('INSTALL.bat is pure ASCII (cmd codepage safety)', !/[^\x00-\x7f]/.test(installBat))
  // v1.12.0 CI lesson 3: %~dp0 can arrive truncated when another program starts
  // the batch — the install root must be verified, not assumed.
  check('INSTALL.bat verifies the install root instead of trusting %~dp0', /if exist "%~dp0package\.json" cd \/d "%~dp0"/.test(installBat))
  check('INSTALL.bat falls back to the working directory for the install root', /if exist "%CD%\\package\.json" set "ROOT=%CD%"/.test(installBat))
  check('INSTALL.bat writes PORT/RT_PORT to .env via env-set.js', /env-set\.js "PORT=%PORT_ARG%"/.test(installBat))
  check('INSTALL.bat creates the firewall rules for LAN access', /HozorPlus Web/.test(installBat))
}

// 8e. the server side: the port is a real, validated setting
const ports = must('src/lib/ports.ts')
if (ports) {
  check('ports.ts resolves the running port from process.env (the launcher already resolved .env)', /process\.env\.PORT/.test(ports))
  check('ports.ts reads/writes the configured port through scripts/env-set.js', /env-set\.js/.test(ports) && /--get/.test(ports))
  check('ports.ts bind-tests a port before it is chosen', /portInUse/.test(ports) && /createServer/.test(ports))
  check('ports.ts lists the machine LAN addresses', /networkInterfaces/.test(ports))
}
const fw = must('src/lib/firewall.ts')
if (fw) {
  check('firewall.ts manages BOTH rules (web + realtime)', /HozorPlus Web/.test(fw) && /HozorPlus Realtime/.test(fw))
  // the module's DOC comment explains why netsh is not used — scan code only
  const fwCode = fw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)\/\/[^\n]*/g, ' ')
  check('firewall.ts parses PowerShell OBJECTS (netsh output is localized)', /ConvertTo-Json/.test(fw) && !/\bnetsh\b/.test(fwCode))
  check('firewall.ts reports elevation honestly', /isElevated/.test(fw))
}
const netRoute = must('src/app/api/network/route.ts')
if (netRoute) {
  check('/api/network validates the port range', /between|۶۵۵۳۵|65535/.test(netRoute))
  check('/api/network refuses a port that is already in use', /portInUse/.test(netRoute))
  check('/api/network refuses the realtime port', /next === rtPort/.test(netRoute))
  check('/api/network keeps the firewall in sync with a port change', /setFirewallRules\(next, nextRt, true\)/.test(netRoute))
  check('/api/network audits port + firewall changes', /NETWORK_PORT_CHANGE/.test(netRoute) && /NETWORK_LAN_ALLOWED/.test(netRoute))
}

// 8f. restore: staged while running, applied at boot before Prisma opens the file
const restore = must('src/lib/db-restore.ts')
if (restore) {
  check('db-restore stages a pending marker (never swaps the open file)', /restore-pending\.json/.test(restore))
  check('db-restore validates the snapshot (header + quick_check on a COPY)', /assertSqliteFile/.test(restore) && /quick_check/.test(restore) && /copyFileSync/.test(restore))
  check('db-restore confines restore to db\\backups (no arbitrary file read)', /backups/.test(restore) && /path\.dirname\(candidate\) !== base/.test(restore))
  check('db-restore takes a safety backup of the CURRENT database first', /pre-restore safety snapshot/.test(restore))
  check('db-restore removes stale -wal/-shm on apply', /-wal/.test(restore) && /-shm/.test(restore))
  check('db-restore records the outcome and always clears the marker', /restore-last\.json/.test(restore) && /unlinkSync\(pendingFile\)/.test(restore))
}
const instr = must('src/instrumentation.ts')
if (instr) {
  check('instrumentation applies a pending restore BEFORE anything opens the DB', /applyPendingRestoreAtBoot/.test(instr) &&
    instr.indexOf('applyPendingRestoreAtBoot') < instr.indexOf('startEbioGateway'))
}
const dbAdminRoute = must('src/app/api/db-admin/route.ts')
if (dbAdminRoute) {
  check('/api/db-admin exposes the restore action with an exact phrase', /action === 'restore'/.test(dbAdminRoute) && /بازیابی/.test(dbAdminRoute))
  check('/api/db-admin reports pending + last restore in GET', /readPendingRestore/.test(dbAdminRoute) && /readLastRestoreOutcome/.test(dbAdminRoute))
}

// 8g. the browser must not hard-code 3003 any more
const shell = must('src/components/app/shell.tsx')
if (shell) {
  check('shell.tsx takes the realtime port from the bootstrap payload', /boot\?\.network\?\.realtimePort/.test(shell))
  check('shell.tsx no longer hard-codes :3003', !/:3003/.test(shell))
  check('shell.tsx keeps the gateway (Caddy ?XTransformPort) mode', /XTransformPort/.test(shell))
}
const boot = must('src/app/api/bootstrap/route.ts')
if (boot) {
  check('/api/bootstrap publishes the live ports', /realtimePort: runningRealtimePort\(\)/.test(boot))
  check('/api/bootstrap decides direct-vs-gateway from the Host header', /req\.headers\.get\('host'\)/.test(boot))
}
const settingsView = must('src/components/app/settings-view.tsx')
if (settingsView) {
  check('Settings has the network card (LAN + port + firewall)', /function NetworkCard/.test(settingsView) && /شبکه و دسترسی/.test(settingsView))
  check('Settings has the restore action on the backup list', /startRestore/.test(settingsView) && /بازیابی/.test(settingsView))
  // v1.12.0 (full restore): the pending banner + the real CANCEL button replaced
  // the old "delete db\restore-pending.json by hand" instruction
  check('Settings warns that a restore fires on the next restart', /بازیابی در انتظار راه‌اندازی مجدد است/.test(settingsView))
  check('Settings can CANCEL a staged restore from the UI', /لغو بازیابی/.test(settingsView) && /action: 'cancel-restore'/.test(settingsView))
}

console.log(`offline-installer: ${passed} تایید شد، ${failed} شکست خورد`)
if (failed > 0) process.exit(1)
