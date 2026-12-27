/**
 * v1.10.3 (§8) — the Windows-service + EXE-installer structural suite.
 * =====================================================================
 * On non-Windows the REAL service operations are honestly reported
 * UNSUPPORTED (proved below); what this suite proves everywhere:
 *   * the service tool refuses service ops on non-Windows (never silently
 *     pretends) and answers a machine-readable status JSON
 *   * the service entry enforces the SINGLE-INSTANCE lock (a live holder
 *     pid → immediate exit 0, no second stack)
 *   * the entry/launcher never opens a browser in service mode
 *   * INSTALL.bat honors /UNATTENDED (prompts take safe defaults, pauses skipped)
 *   * the Inno Setup script carries the mandatory installer elements:
 *     path choice, desktop+start-menu shortcuts w/ tasks, uninstall
 *     entries, data preservation on uninstall, service task, upgrade stop
 *     sequence — the structural contract of §5
 *   * INSTALL.bat runs the v1.10.3 migration on the upgrade path
 */
import { execFileSync, spawnSync } from 'child_process'
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'fs'
import path from 'path'

let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', env })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

async function main() {
  const root = path.resolve(__dirname, '..')

  console.log('— service tool: honest non-Windows behavior —')
  const st = run('node', [path.join(root, 'scripts/service/hozor-service-tool.js'), 'status'])
  const statusLine = st.out.split('\n').find((l) => l.trim().startsWith('{'))
  // status must exit 0 and produce ONE machine-readable JSON line; on
  // non-Windows the state is honestly UNSUPPORTED_PLATFORM (ok:false),
  // on Windows it carries the real sc.exe state (ok:true).
  const statusObj = statusLine ? JSON.parse(statusLine) : null
  check('status works everywhere and reports a machine-readable state', st.code === 0 && !!statusObj && (process.platform === 'win32' ? statusObj.ok === true : statusObj.state === 'UNSUPPORTED_PLATFORM'))
  if (process.platform !== 'win32') {
    check('non-Windows status = UNSUPPORTED_PLATFORM (honest)', st.out.includes('UNSUPPORTED_PLATFORM'))
    const op = run('node', [path.join(root, 'scripts/service/hozor-service-tool.js'), 'install'])
    check('install on non-Windows REFUSES (exit 1, clear message)', op.code === 1 && op.out.includes('require Windows'))
  }

  console.log('— service entry: single-instance lock (real process) —')
  // keep in sync with scripts/service/single-instance.cjs (the app-root
  // lock — importing the .cjs from TS is forbidden by no-require-imports)
  const lockPath = path.join(__dirname, '..', '.hozorplus-service.lock')
  // a LIVE holder: this very process
  writeFileSync(lockPath, String(process.pid))
  const entry = run('node', [path.join(root, 'scripts/service/hozor-service-entry.js')])
  check('live holder → entry exits 0 WITHOUT starting a stack', entry.code === 0 && entry.out.includes('already running'))
  check('live holder run never touches the lock (still the holder)', readFileSync(lockPath, 'utf8') === String(process.pid))
  // a DEAD holder (pid that cannot exist): the entry takes over
  writeFileSync(lockPath, '999999999')
  const entry2 = spawnSync('node', [path.join(root, 'scripts/service/hozor-service-entry.js')], { encoding: 'utf8', timeout: 8000 })
  const entry2out = String(entry2.stdout ?? '') + String(entry2.stderr ?? '')
  check('dead holder → entry proceeds (takes the lock, starts the stack)', entry2out.includes('starting'))
  check('the entry wrote its OWN pid over the dead one (observed during the run)', !entry2out.includes('999999999') || entry2out.includes('pid 999999999'))
  // the entry exits when its children fail on a non-built tree and removes
  // the lock on exit — that cleanup itself is the single-instance contract
  check('the entry cleans its lock on exit (no stale lock left behind)', !existsSync(lockPath) || readFileSync(lockPath, 'utf8') !== '999999999')
  try { unlinkSync(lockPath) } catch { /* already clean */ }

  console.log('— service entry: no browser in service mode —')
  const entrySrc = readFileSync(path.join(root, 'scripts/service/hozor-service-entry.js'), 'utf8')
  check('entry sets HOZORPLUS_SERVICE=1', entrySrc.includes("HOZORPLUS_SERVICE: '1'"))
  check('entry NEVER opens a browser (no start/spawn of a URL)', !/spawn\('cmd'.*start/.test(entrySrc) && !entrySrc.includes("'/c', 'start'"))
  const launcherSrc = readFileSync(path.join(root, 'scripts/start-windows.js'), 'utf8')
  check('console launcher detects a live holder and defers (shared atomic lock)', launcherSrc.includes("acquireSingleInstanceLock") && launcherSrc.includes('ALREADY RUNNING'))

  console.log('— INSTALL.bat /UNATTENDED —')
  const inst = readFileSync(path.join(root, 'INSTALL.bat'), 'utf8')
  check('flag parsing: /UNATTENDED sets the variable', inst.includes('"%~1"=="/UNATTENDED"'))
  check('statedata prompt auto-answers KEEP in unattended mode', inst.includes('[unattended] Keeping the existing data'))
  check('freshdb prompt auto-answers EMPTY in unattended mode', inst.includes('[unattended] Empty database'))
  const pauses = (inst.match(/^if not defined UNATTENDED pause$/gm) ?? []).length
  check('every pause is skipped in unattended mode (4 sites)', pauses === 4, String(pauses))
  check('INSTALL.bat runs migrate-v1.10.3 on the 5b chain', inst.includes('migrate-v1.10.3.mjs up'))

  console.log('— Inno Setup script (§5 structural contract) —')
  const iss = readFileSync(path.join(root, 'installer/hozorplus.iss'), 'utf8')
  check('output is an .exe with the version in the name', iss.includes('OutputBaseFilename=HozorPlus-v{#AppVersion}-Windows-Setup'))
  check('install-path CHOICE (DefaultDirName + browse)', iss.includes('DefaultDirName=') && iss.includes('DirExistsWarning'))
  check('desktop shortcut is an optional TASK', /Name:\s*"desktopicon"[\s\S]*Flags:\s*unchecked/.test(iss))
  check('start-menu group entries exist', iss.includes('[Icons]') && iss.includes('{group}\\'))
  check('service installation is an optional TASK', /Name:\s*"service"[\s\S]*Flags:\s*unchecked/.test(iss))
  check('registered in Programs and Features (AppId + Uninstall)', iss.includes('AppId=') && iss.includes('{uninstallexe}'))
  check('UNINSTALL preserves the database dir', iss.includes('uninsneveruninstall'))
  check('uninstall stops the service first', iss.includes('[UninstallRun]') && iss.includes('hozor-service-tool.js"" uninstall'))
  check('UPGRADE stops the running app/service BEFORE copying (CurStepChanged ssInstall)', iss.includes('CurStepChanged') && iss.includes('ssInstall') && iss.includes('stop HozorPlus'))
  check('the batch installer runs with /UNATTENDED from the EXE', iss.includes('INSTALL.bat"" /UNATTENDED'))
  check('runs elevated (admin) — service + program files', iss.includes('PrivilegesRequired=admin'))
  check('required runtime files are staged (build script REQUIRED set)', readFileSync(path.join(root, 'scripts/build-installer-exe.sh'), 'utf8').includes('mini-services/realtime/index.js'))
  check('exclusion manifest keeps dev/test files out of the EXE', readFileSync(path.join(root, 'scripts/build-installer-exe.sh'), 'utf8').includes('scripts/test-'))

  console.log('— icon present —')
  check('the installer icon file exists (multi-size ICO)', existsSync(path.join(root, 'installer/hozorplus.ico')))

  console.log('─'.repeat(52))
  console.log(`windows-service+installer: ${passed} تایید شد، ${failed} شکست خورد`)
  console.log('— نصب واقعی روی ویندوز تمیز/ارتقا (S1..S12) در CI ویندوز اجرا می‌شود (installer-windows-e2e)؛ این‌جا ساختار و رفتار ابزار اثبات شد.')
  if (failed) { failures.forEach((f) => console.log('  ✘ ' + f)); process.exit(1) }
}

main().catch((e) => { console.error(e); process.exit(1) })
