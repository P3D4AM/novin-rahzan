/**
 * v1.9.0 test suite — scripts/build-with-lock.js (REAL execution).
 * =================================================================
 * The wrapper is executed FOR REAL (child processes and all) on this host:
 *   * lock acquire / release lifecycle (dry-run hook)
 *   * a SECOND run while the holder is alive → exit 2, lock untouched
 *   * a stale lock (dead pid) → renamed aside, build proceeds
 *   * child exit-code propagation (a FAKE npm on PATH exits 0/7)
 *   * npm missing entirely → clean error, lock released, exit 1
 *   * SIGTERM forwarding → child dies, lock released, no orphan
 *   * argument whitelist: unsafe args rejected before any spawn
 * The WINDOWS-specific spawn path (%ComSpec% /d /s /c "npm.cmd …") cannot run
 * on Linux — it is executed end-to-end by the installer-windows-e2e workflow
 * on real windows-latest runners (scenario: build + lock release).
 *
 * Run: npx tsx scripts/test-build-lock.ts
 */
import { execFileSync, spawn } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

const root = path.resolve(__dirname, '..')
const script = path.join(root, 'scripts', 'build-with-lock.js')
const lockPath = path.join(root, '.build-lock.json')

let passed = 0
let failed = 0
const failures: string[] = []
function section(t: string) { console.log(`\n━━━ ${t}`) }
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

function run(args: string[], opts: { env?: Record<string, string> } = {}): { code: number; out: string } {
  try {
    const out = execFileSync('node', [script, ...args], {
      cwd: root,
      encoding: 'utf-8',
      env: { ...process.env, ...(opts.env ?? {}) },
      timeout: 60_000,
    })
    return { code: 0, out }
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { code: err.status ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
  }
}

function cleanLock() {
  for (const f of fs.readdirSync(root).filter((f) => f.startsWith('.build-lock'))) {
    fs.rmSync(path.join(root, f))
  }
}
function lockExists() { return fs.existsSync(lockPath) }

async function main() {
// ---------------------------------------------------------------------------

section('چرخهٔ قفل: گرفتن و آزادسازی (dry-run واقعی)')
{
  cleanLock()
  const r = run(['--dry-run'])
  check('dry-run با کد ۰ تمام می‌شود', r.code === 0, `code=${r.code}`)
  check('قفل گرفته شد (پیام)', r.out.includes('قفل Build گرفته شد'))
  check('قفل پس از پایان آزاد شد (فایل حذف)', !lockExists())
  cleanLock()
}

section('اجرای همزمان: رد با کد ۲ بدون دست زدن به قفل')
{
  cleanLock()
  const holder = spawn('node', [script, '--dry-run'], { cwd: root, stdio: 'pipe' })
  // wait until the lock file exists (the holder took it)
  let waited = 0
  while (!lockExists() && waited < 5000) { await new Promise((r) => setTimeout(r, 50)); waited += 50 }
  check('نفر اول قفل را گرفت', lockExists())
  const second = run(['--dry-run'])
  check('نفر دوم رد شد (exit 2)', second.code === 2, `code=${second.code}`)
  check('پیام رد شدن فارسی و روشن است', second.out.includes('یک Build دیگر همین الان در حال اجراست'))
  check('قفلِ نفر اول دست نخورد', lockExists())
  holder.kill()
  await new Promise((r) => holder.on('exit', r))
  cleanLock()
}

section('قفلِ مرده (stale): کنار گذاشته می‌شود و Build ادامه می‌یابد')
{
  cleanLock()
  // a pid that is guaranteed dead: spawn + wait for exit, reuse its pid
  const dead = spawn('node', ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await new Promise((r) => dead.on('exit', r))
  fs.writeFileSync(lockPath, JSON.stringify({ pid: dead.pid, startedAt: new Date().toISOString(), command: 'npm run build' }), 'utf-8')
  const r = run(['--dry-run'])
  check('با قفل مرده ادامه می‌دهد (exit 0)', r.code === 0, `code=${r.code}`)
  const staleFiles = fs.readdirSync(root).filter((f) => f.startsWith('.build-lock.stale-'))
  check('قفل مرده به فایل stale- منتقل شد (شواهد حفظ)', staleFiles.length === 1)
  check('در پایان قفل جدید آزاد شد', !lockExists())
  cleanLock()
}

section('انتقال کد خروج فرزند (npm قلابی روی PATH)')
{
  cleanLock()
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-npm-'))
  for (const [code, name] of [[0, 'ok'], [7, 'fail']] as const) {
    const fake = path.join(fakeBin, 'npm')
    fs.writeFileSync(fake, `#!/bin/sh\necho "fake npm run build (exit ${code})"\nexit ${code}\n`)
    fs.chmodSync(fake, 0o755)
    const r = run([], { env: { PATH: `${fakeBin}:${process.env.PATH}` } })
    check(`npm قلابی با ${code} → wrapper هم ${code}`, r.code === code, `code=${r.code}`)
    check('قفل پس از فرزند آزاد شد', !lockExists())
  }
  fs.rmSync(fakeBin, { recursive: true, force: true })
  cleanLock()
}

section('نبودن npm: خطای تمیز، آزادسازی قفل، exit 1')
{
  cleanLock()
  // a PATH that has NODE but no npm anywhere: a temp dir with a single
  // `node` symlink plus the plain system dirs (node itself must stay
  // resolvable for the wrapper script).
  const nodeOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'node-only-'))
  fs.symlinkSync(process.execPath, path.join(nodeOnly, 'node'))
  const r = run([], { env: { PATH: nodeOnly } })
  check('بدون npm → exit 1', r.code === 1, `code=${r.code}`)
  check('پیام خطای اجرای npm چاپ شد', r.out.includes('اجرای npm ناموفق'))
  check('قفل آزاد شد (فایل حذف)', !lockExists())
  fs.rmSync(nodeOnly, { recursive: true, force: true })
  cleanLock()
}

section('فرافرستادن سیگنال: فرزند کشته می‌شود و قفل آزاد می‌شود')
{
  cleanLock()
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-npm-'))
  const fake = path.join(fakeBin, 'npm')
  fs.writeFileSync(fake, '#!/bin/sh\ntrap "" TERM\nsleep 30\n')
  fs.chmodSync(fake, 0o755)
  const child = spawn('node', [script], {
    cwd: root,
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
    stdio: 'pipe',
  })
  let waited = 0
  while (!lockExists() && waited < 8000) { await new Promise((r) => setTimeout(r, 50)); waited += 50 }
  check('قفل گرفته شد', lockExists())
  child.kill('SIGTERM')
  const start = Date.now()
  let exited = false
  await new Promise<void>((resolve) => {
    child.on('exit', () => { exited = true; resolve() })
    setTimeout(resolve, 15_000)
  })
  check('wrapper با سیگنال ظرف ۱۵ ثانیه خارج شد', exited, `${Date.now() - start}ms`)
  await new Promise((r) => setTimeout(r, 300))
  check('قفل پس از سیگنال آزاد شد', !lockExists())
  fs.rmSync(fakeBin, { recursive: true, force: true })
  cleanLock()
}

section('اعتبارسنجی آرگومان‌ها (قابل تزریق نیست)')
{
  cleanLock()
  const r = run(['--dry-run', 'hello; rm -rf /'])
  check('آرگومان ناامن رد می‌شود', r.code === 1, `code=${r.code}`)
  check('پیام رد آرگومان چاپ شد', r.out.includes('آرگومان نامعتبر'))
  cleanLock()
  const r2 = run(['--dry-run', '--profile'])
  check('آرگومان بی‌خطر مجاز است', r2.code === 0, `code=${r2.code}`)
  cleanLock()
}

section('ساختار: مسیر ویندوزی پشتیبانی می‌شود (کد)')
{
  const src = fs.readFileSync(script, 'utf-8')
  check('مسیر win32 با %ComSpec% و /d /s /c ساخته می‌شود', src.includes("process.env.comspec || process.env.ComSpec || 'cmd.exe'") && src.includes("'/d', '/s', '/c'"))
  check('windowsVerbatimArguments فعال است (اجرای صحیح cmd)', src.includes('windowsVerbatimArguments: true'))
  check('npm.cmd (نه spawn مستقیم .cmd بدون shell) اجرا می‌شود', src.includes("'npm.cmd', 'run', 'build'"))
  check('فرافرستانی SIGINT/SIGTERM/SIGHUP موجود است', src.includes("process.on('SIGINT'") && src.includes("process.on('SIGTERM'") && src.includes("process.on('SIGHUP'"))
  check('آزادسازی قفل در رویداد exit (بهداشت آخر)', src.includes("process.on('exit'"))
}

}

main().then(() => {
console.log('\n══════════════════════════════════════════')
console.log(`مجموعهٔ build-lock: ${passed} تایید شد، ${failed} شکست خورد`)
if (failures.length) {
  console.log('شکست‌ها:')
  for (const f of failures) console.log('  ✘ ' + f)
}
console.log('══════════════════════════════════════════')
}).catch((e) => { console.error(e); process.exit(1) })
