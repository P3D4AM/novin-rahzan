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

console.log(`offline-installer: ${passed} تایید شد، ${failed} شکست خورد`)
if (failed > 0) process.exit(1)
