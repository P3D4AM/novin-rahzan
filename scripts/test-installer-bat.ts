/**
 * v1.9.1 test suite — INSTALL.bat structure & semantics (order + exit codes).
 * =====================================================================
 * INSTALL.bat is a Windows batch script; on Linux it cannot be EXECUTED, so
 * this suite pins its STRUCTURE: the order of the stages, the exit-code gate
 * after every stage, the numbering, the per-stage distinct error messages and
 * the absence of anything that could delete the user's database or .env.
 * The REAL end-to-end execution (install → generate → verify → db push →
 * re-run with preserved data) is covered by scripts/test-installer-real.sh
 * (Linux sandbox / CI) and the GitHub Actions windows E2E workflow
 * (windows-latest runs the real thing).
 *
 * v1.9.1 (the v1.9.0 audit fix) — the batch is DELAYED-EXPANSION-FREE:
 *   * `setlocal DisableDelayedExpansion` and ZERO `!VAR!` occurrences — a
 *     path with "!" (C:\Ho!zor) corrupts under EnableDelayedExpansion
 *   * the DB-state dispatch uses goto labels instead of nested if-blocks
 *   * DATABASE_URL is percent-encoded by scripts/dburl-from-path.mjs (Node),
 *     not by batch substitution (which only handled spaces and mangled "!"
 *     and "%" paths) — that helper is FUNCTIONALLY tested here (it runs on
 *     Linux too)
 *   * a NON-ASCII install path is detected and refused BEFORE anything is
 *     written (cmd's codepage cannot carry Persian paths)
 *
 * Run: npx tsx scripts/test-installer-bat.ts
 */
import * as fs from 'fs'
import * as path from 'path'
import { execFileSync } from 'child_process'

const batRaw = fs.readFileSync(path.resolve(__dirname, '..', 'INSTALL.bat'), 'utf-8')
// v1.9.0: INSTALL.bat is committed with CRLF (see .gitattributes) — normalize
// for substring/regex checks so the suite is line-ending-agnostic.
const bat = batRaw.replace(/\r\n/g, '\n')
// MESSAGE-CONTENT view: every literal paren inside an echo line is ^-escaped
// in the batch file (cmd prints it WITHOUT the caret); assertions about the
// USER-VISIBLE text use this unescaped view.
const batMsg = bat.replace(/\^([()])/g, '$1')

let passed = 0
let failed = 0
const failures: string[] = []
function section(t: string) { console.log(`\n━━━ ${t}`) }
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}
const idx = (s: string) => bat.indexOf(s)
/** index of a goto LABEL (line-start `:name`) — not its first dispatch mention */
const labelIdx = (name: string) => {
  const m = bat.match(new RegExp(`^:${name}\\s*$`, 'm'))
  return m && m.index !== undefined ? m.index : -1
}

/** run a repo script with the CURRENT node, capturing exit code + stdout */
function sh(cmd: string, args: string[], envExtra: Record<string, string> = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf-8',
      env: { ...process.env, ...envExtra },
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, stdout, stderr: '' }
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

section('ترتیب صحیح مراحل (اصلاح اصلی v1.8.1)')
{
  const npmInstall = idx('call npm install --no-audit --no-fund --ignore-scripts=false')
  const prismaGenerate = idx('call npx prisma generate')
  const verify = idx('node scripts\\verify-native.js')
  const dbPush = idx('call npx prisma db push --skip-generate')
  const envWrite = idx('node scripts\\env-ensure.js')
  const build = idx('node scripts\\build-with-lock.js')
  check('همهٔ مراحل کلیدی در فایل وجود دارند', [npmInstall, prismaGenerate, verify, dbPush, envWrite, build].every((i) => i >= 0))
  check('npm install قبل از prisma generate است', npmInstall >= 0 && npmInstall < prismaGenerate)
  check('prisma generate قبل از verify-native است (باگ ترتیب v1.8.0 برطرف شد)', prismaGenerate >= 0 && prismaGenerate < verify, `generate=${prismaGenerate}, verify=${verify}`)
  check('verify-native قبل از db push است', verify >= 0 && verify < dbPush)
  check('db push قبل از نوشتن .env است', dbPush < envWrite)
  check('بیلد آخرین مرحلهٔ اجرایی است', build > envWrite)
}

section('بررسی Exit Code در هر مرحله')
{
  const stages: [string, string][] = [
    ['npm install', 'call npm install --no-audit --no-fund --ignore-scripts=false'],
    ['prisma generate', 'call npx prisma generate'],
    ['verify-native', 'node scripts\\verify-native.js'],
    ['db push', 'call npx prisma db push --skip-generate'],
    ['env-ensure', 'node scripts\\env-ensure.js'],
    ['build', 'node scripts\\build-with-lock.js'],
  ]
  for (const [label, cmd] of stages) {
    const at = idx(cmd)
    // the exit-code gate must appear right after the command (before the next stage label)
    const after = bat.slice(at + cmd.length, at + cmd.length + 700)
    check(`مرحلهٔ ${label} دارای دروازهٔ Exit Code است`, at >= 0 && /if errorlevel 1/.test(after), after.slice(0, 120).replace(/\n/g, ' '))
  }
}

section('شماره‌گذاری مراحل — پیوسته و بدون تکرار')
{
  const nums = [...bat.matchAll(/\[(\d)\/8\]/g)].map((m) => m[1])
  // v1.10.2: stage 5's label now appears in BOTH install branches («Upgrade
  // detected: …» / «Creating SQLite database schema …») and the sub-stages
  // 4b/5b/5c are intentional. The pinned contract: every MAIN stage 1..8 is
  // present, in order, with stage 5 allowed twice (the two branch labels).
  check('همهٔ مراحل اصلی ۱..۸ موجودند', JSON.stringify([...new Set(nums)]) === JSON.stringify(['1','2','3','4','5','6','7','8']), JSON.stringify(nums))
  const dedup = nums.filter((n, i) => i === 0 || n !== nums[i - 1])
  check('شماره‌ها به‌ترتیب ۱..۸ هستند (برچسب دوم مرحلهٔ ۵ = شاخهٔ ارتقا، مجاز)', JSON.stringify(dedup) === JSON.stringify(['1','2','3','4','5','6','7','8']), JSON.stringify(nums))
  check('زیرمرحله‌های 4b/5b/5c موجودند (پشتیبان/مهاجرت/همگرانی ارتقا)', batRaw.includes('[4b/8]') && batRaw.includes('[5b/8]') && batRaw.includes('[5c/8]'))
  check('شمارهٔ ناشناخته وجود ندارد (فقط ۱..۸)', [...new Set(nums)].every((n) => '12345678'.includes(n)), JSON.stringify(nums))
}

section('پیام‌های خطای اختصاصی هر مرحله (نه پیام کلی)')
{
  check('پیام اختصاصی شکست npm install', batMsg.includes('npm install failed (stage 2/8)'))
  check('پیام اختصاصی شکست Prisma Generate', batMsg.includes('Prisma Client generation failed (stage 3/8)'))
  check('پیام اختصاصی شکست Native Verification', batMsg.includes('Native dependency verification failed (stage 4/8)'))
  check('پیام اختصاصی شکست db push', batMsg.includes('Database schema creation failed (stage 5/8)'))
  check('پیام اختصاصی شکست بیلد', batMsg.includes('Production build failed (stage 8/8)'))
  check('پیام اختصاصی نبودن npm (بررسی Node و npm)', batMsg.includes('npm was not found on this computer'))
  check('پیام کلی «Fix the npm scripts policy» حذف شده است', !batMsg.includes('Fix the npm scripts policy'))
  check('پیام شکست verify به علت واقعی ارجاع می‌دهد (خطوط [X])', batMsg.includes('The [X] lines above state the EXACT missing item'))
}

section('حفاظت از دیتابیس و .env کاربر')
{
  const destructive = [...bat.matchAll(/^\s*(del|erase|rd|rmdir|format)\s+/gim)]
  check('هیچ دستور حذف فایل/پوشه‌ای در INSTALL.bat نیست', destructive.length === 0, JSON.stringify(destructive.map((m) => m[0])))
  check('دیتابیس موجود به‌طور پیش‌فرض نگه داشته می‌شود', batMsg.includes('your data is KEPT - nothing is deleted'))
  check('بازنشانی دیتابیس فقط با تأیید صریح کاربر', batMsg.includes('Reset the database and load fresh DEMO data? [y/N]'))
  check('.env با env-ensure نوشته می‌شود (حافظ متغیرهای موجود)', bat.includes('env-ensure.js "DATABASE_URL=%DBURL%"'))
  check('env-ensure با حفظ متغیرها مستند شده است', batMsg.includes('existing variables and secrets are preserved'))
  check('db push با --skip-generate (تولید جدا در مرحلهٔ ۳)', bat.includes('db push --skip-generate'))
}

section('بررسی Node و npm قبل از نصب (مرحلهٔ ۱/۸)')
{
  check('بررسی وجود node', bat.includes('where node >nul'))
  check('بررسی نسخهٔ node ≥ 20', bat.includes('%NODEMAJ% LSS 20'))
  check('بررسی وجود npm', bat.includes('where npm >nul'))
  check('نمایش نسخهٔ npm', bat.includes('npm -v'))
}

section('ارجاع به مستند allowScripts')
{
  check('INSTALL.bat به مستند allowScripts ارجاع می‌دهد', bat.includes('docs/INSTALLER-NPM-SCRIPTS.md'))
  check('از --dangerously-allow-all-scripts استفاده نمی‌شود', !bat.includes('--dangerously-allow-all-scripts'))
}

// ===================== v1.9.0 sections =====================

section('وضعیت‌های دیتابیس — تطبیق صریح با goto (v1.9.1: بدون Delayed Expansion؛ v1.9.2: NO_SCHEMA/NO_FILE = خطا)')
{
  // v1.9.1: the dispatch is a flat sequence of `if "%DB_STATE%"=="X" goto :label`
  // lines — no nested if/else blocks, no delayed expansion anywhere
  check('شاخهٔ DATA: حفظ دیتابیس موجود', bat.includes('if "%DB_STATE%"=="DATA" goto :statedata'))
  check('شاخهٔ EMPTY: انتخاب دیتابیس خالی/نمونه', bat.includes('if "%DB_STATE%"=="EMPTY" goto :freshdb'))
  // v1.9.2: NO_SCHEMA and NO_FILE are ERRORS now — stage 5 (prisma db push)
  // already ran, so an unreadable schema / missing file is a real problem and
  // must STOP; the old "treated as a fresh database" could seed over data the
  // detector failed to read.
  check('شاخهٔ NO_SCHEMA: توقف با خطای صریح (v1.9.2)', bat.includes('if "%DB_STATE%"=="NO_SCHEMA" goto :noschema') && (() => {
    const b = bat.slice(labelIdx('noschema'), labelIdx('nofile'))
    return b.includes('goto :fail') && !b.includes('goto :freshdb') && batMsg.includes('The database file exists but its schema could not be read')
  })())
  check('شاخهٔ NO_FILE: توقف با خطای صریح (v1.9.2)', bat.includes('if "%DB_STATE%"=="NO_FILE" goto :nofile') && (() => {
    const b = bat.slice(labelIdx('nofile'), labelIdx('statedata'))
    return b.includes('goto :fail') && !b.includes('goto :freshdb') && batMsg.includes('No database file exists even though stage 5')
  })())
  check('هیچ شاخه‌ای به جز EMPTY به :freshdb نمی‌رود (v1.9.2)', (() => {
    const dispatch = bat.slice(bat.indexOf('if "%DB_STATE%"=="DATA"'), bat.indexOf(':noschema'))
    const gotos = [...dispatch.matchAll(/goto :([a-z]+)/gi)].map((m) => m[1])
    return gotos.filter((g) => g === 'freshdb').length === 1
  })())
  check('شاخهٔ نهایی: وضعیت ناشناخته = خطا و توقف', bat.includes('Unknown database state: %DB_STATE%'))
  // the unknown-state branch must FAIL, not fall through to the fresh choice:
  const unknownBranch = bat.slice(bat.indexOf('Unknown database state'), bat.indexOf('Unknown database state') + 400)
  check('وضعیت ناشناخته به :fail می‌رود (نه به انتخاب دیتابیس خالی)', /goto :fail/.test(unknownBranch))
  check('وضعیت ناشناخته هیچ‌وقت «خالی» تلقی نمی‌شود (تطبیق صریح هر ۴ حالت)',
    ['DATA', 'EMPTY', 'NO_SCHEMA', 'NO_FILE'].every((s) => bat.includes(`"${s}" goto :`)),
  )
  // the fresh-choice label must be reachable ONLY from the known-fresh states
  check('برچسب :freshdb فقط پس از شاخه‌های شناخته‌شدهٔ تازه است', bat.includes(':freshdb') && !bat.includes('else (\n    goto :freshdb'))
  const dataBranch = bat.slice(bat.indexOf(':statedata'), bat.indexOf('goto :afterdb'))
  // v1.10.3 note: the :statedata block ALSO holds the unattended early-exit;
  // the INTERACTIVE set /p must sit in THIS branch (after the unattended return).
  check('برچسب :statedata موجود است (شاخهٔ DATA بدون بلوک تودرتو)', bat.indexOf(':statedata') >= 0)
  check('شاخهٔ DATA پس از انتخاب پیش‌فرض به :afterdb می‌رسد', bat.includes('goto :afterdb'))
  // v1.10.3: the SAME prompt string appears twice — the interactive DATA prompt
  // AND the unattended auto-answer echo ('[unattended] Keeping the existing data'
  // lives right under it). The contract: the set /p RESET prompt exists ONLY in
  // the :statedata branch, never in the fresh-db path.
  const resetPrompts = (batRaw.replace(/\r\n/g, '\n').match(/set \/p "ASK=   Reset the database/g) ?? []).length
  // v1.10.3: the ASK prompt lives AFTER the unattended early-exit inside the
  // :statedata block (correct flow); slice to the real branch end (:dbempty).
  const statedataBranch = bat.slice(bat.indexOf(':statedata'), bat.indexOf(':dbempty'))
  check('prompt بازنشانی فقط در شاخهٔ DATA است (نه در دیتابیس تازه)', resetPrompts === 1 && statedataBranch.includes('set /p "ASK=   Reset the database'))
  // v1.9.1: the interactive prompt must use %ASK% (no !ASK!) so the answer
  // cannot be corrupted by an exclamation mark typed by the user
  check('جواب prompt بازنشانی با %ASK% خوانده می‌شود (بدون !ASK!)', bat.includes('if /i "%ASK%"=="y"'))
}

section('اعتبارسنجی انتخاب دیتابیس خالی/نمونه (v1.9.2: ورودی کاربر اعتبارسنجی می‌شود)')
{
  check('پیش‌فرض انتخاب = ۱ (دیتابیس خالی)', batMsg.includes('[default 1]'))
  check('ورودی خالی (Enter) صریحاً به ۱ تفسیر می‌شود', bat.includes('if not defined DBMODE set "DBMODE=1"'))
  check('ورودی ۱ مسیر خالی را فعال می‌کند', bat.includes('if "%DBMODE%"=="1" goto :dbempty'))
  check('فقط ورودی صریح «۲» مسیر Demo را فعال می‌کند', bat.includes('if "%DBMODE%"=="2" goto :dbdemo'))
  // v1.9.2: any other answer must RE-ASK (not silently run the default path)
  const fresh = bat.slice(labelIdx('freshdb'), labelIdx('dbempty'))
  check('پاسخ نامعتبر دوباره پرسیده می‌شود (حلقهٔ goto :freshdb)', fresh.includes('goto :freshdb'))
  check('پس از ۵ پاسخ نامعتبر، توقف تمیز با :fail', fresh.includes('GEQ 5') && fresh.includes('goto :fail'))
  check('پیام راهنما برای پاسخ نامعتبر موجود است', batMsg.includes('The answer was not understood'))
  check('seed فقط با --yes اجرا می‌شود (تأیید صریح)', (() => {
    const demo = bat.slice(labelIdx('dbdemo'), labelIdx('dbdemo') + 300)
    return demo.includes('tsx scripts\\db-admin.ts seed --yes')
  })())
  check('بازنشانی فقط با پاسخ صریح y رخ می‌دهد (حساس به حروف)', bat.includes('if /i "%ASK%"=="y"'))
  check('عدم تعریف DBMODE (ورودی خالی) = مسیر خالی امن', /set "DBMODE="\s*\nset \/p/.test(bat))
  check('ensure-admin پس از انتخاب پیش‌فرض اجرا می‌شود', (() => {
    const empty = bat.slice(labelIdx('dbempty'), labelIdx('dbempty') + 300)
    return empty.includes('tsx scripts\\db-admin.ts ensure-admin')
  })())
  check('هر دو مسیر خالی/نمونه با goto :afterdb پایان می‌یابند', (() => {
    const empty = bat.slice(labelIdx('dbempty'), labelIdx('dbdemo'))
    const demo = bat.slice(labelIdx('dbdemo'), labelIdx('afterdb'))
    return empty.includes('goto :afterdb') && demo.includes('goto :afterdb')
  })())
}

section('بیلد با قفل — بدون دور زدن Lock')
{
  check('مرحلهٔ ۸ از build-with-lock.js استفاده می‌کند', bat.includes('node scripts\\build-with-lock.js'))
  // the bypass the real-machine workaround used — direct `npm run build` —
  // must NOT be present as a build path
  const directBuild = [...bat.matchAll(/^\s*call npm run build\s*$/gim)]
  check('اجرای مستقیم «npm run build» (دور زدن قفل) وجود ندارد', directBuild.length === 0, JSON.stringify(directBuild.map((m) => m[0])))
  check('پیام خطای اختصاصی مرحلهٔ ۸ (بیلد)', batMsg.includes('Production build failed (stage 8/8)'))
}

section('ساختار Batch — پرانتز، بدون Delayed Expansion، مسیرها، پایان پنجره')
{
  // v1.9.1: delayed expansion must be OFF for the whole file — a path with
  // "!" (C:\Ho!zor) silently corrupts every !VAR! expansion
  check('DisableDelayedExpansion در ابتدای فایل فعال است (v1.9.1)', /^setlocal DisableDelayedExpansion/m.test(bat))
  check('setlocal EnableDelayedExpansion هرگز اجرا نمی‌شود (فقط در توضیحات است)', !/^\s*setlocal\s+EnableDelayedExpansion/im.test(bat))
  // !VAR! must not appear on any EXECUTABLE line (REM comments may explain
  // the old defect and mention it)
  const execLines = bat.split('\n').filter((l) => !/^\s*(rem|::)/i.test(l))
  check('هیچ الگوی !VAR! (توسعهٔ تأخیری) در خطوط اجرایی نیست', !execLines.some((l) => /(^|[^A-Za-z0-9_])![A-Za-z_][A-Za-z0-9_]*!/.test(l)))
  check('CRLF: فایل batch با پایان خط ویندوزی است', batRaw.includes('\r\n'), 'file has LF-only endings')
  check('فایل batch خالص ASCII است (بدون مشکل codepage)', /^[%\x20-\x7e\r\n\t]*$/.test(batRaw))
  // every echo INSIDE a parenthesized block must have ESCAPED literal parens
  // (an unescaped ')' inside a block closes it and corrupts the flow)
  let unescaped = 0
  const bad: string[] = []
  for (const m of bat.matchAll(/^\s*echo (.*)$/gim)) {
    const text = m[1].replace(/\^./g, '') // remove escaped chars
    // count parens NOT preceded by a caret in the ORIGINAL line
    const orig = m[1]
    for (let i = 0; i < orig.length; i++) {
      if (orig[i] === '(' && (i === 0 || orig[i - 1] !== '^')) {
        // opening paren inside an echo is fine ONLY outside blocks; INSTALL.bat
        // keeps echos with parens inside blocks escaped — flag any raw '('
        unescaped++; bad.push(m[0].trim().slice(0, 60)); break
      }
      if (orig[i] === ')' && (i === 0 || orig[i - 1] !== '^')) {
        unescaped++; bad.push(m[0].trim().slice(0, 60)); break
      }
    }
  }
  check('هیچ echo داخل بلوک، پرانتز بدون ^ ندارد', unescaped === 0, JSON.stringify(bad.slice(0, 3)))
  // paths with spaces: every COMMAND that receives %ROOT% as an argument
  // (if exist / mkdir / node / copy …) must quote it; echo/set display is safe
  const rootCommandLines = bat
    .split('\n')
    .filter((l) => /%ROOT%/.test(l))
    .filter((l) => !/^\s*(echo|rem|::|set\s)/i.test(l))
  const unquotedUse = rootCommandLines.filter((l) => {
    // strip quoted segments; any remaining raw %ROOT% = unquoted use
    return /%ROOT%/.test(l.replace(/"[^"]*"/g, ''))
  })
  check('مسیر %ROOT% در آرگومان دستورها داخل گیومه است', unquotedUse.length === 0, JSON.stringify(unquotedUse.slice(0, 3)))
  // v1.9.1: the URL is built by Node (dburl-from-path.mjs) — the old batch
  // substitution (!DBURL: =%%20!) only handled spaces and mangled "%"/"!" paths
  check('DATABASE_URL توسط dburl-from-path.mjs ساخته می‌شود (کدگذاری واقعی UTF-8)', bat.includes('node scripts\\dburl-from-path.mjs "%ROOT%\\db\\custom.db"'))
  check('خروجی dburl-from-path با دروازهٔ خطا بررسی می‌شود', /if not defined DBURL/.test(bat))
  check('جایگزینی رشته‌ای قدیمی batch برای URL حذف شده است', !bat.includes('!DBURL: =%%20!') && !bat.includes('!DBURL:\\=/!'))
  // v1.12.0: the success pause may be guarded (an unattended/hidden console has
  // nobody to press a key — an UNGUARDED pause once hung a CI job for 70 min).
  // The window must still stay open for a real double-click user, so the
  // guarded form counts too.
  check('پنجره در پایان موفق بسته نمی‌شود (pause)',
    /echo\s+\n?pause|echo\.$\s*pause/m.test(bat) || bat.includes('\npause\n') || /if not defined UNATTENDED pause/.test(bat))
  const failBlock = bat.slice(bat.indexOf(':fail'))
  check('پنجره پس از شکست هم بسته نمی‌شود (pause در :fail)', failBlock.includes('pause'))
  check('خروج شکست کد ۱ است', failBlock.includes('exit /b 1'))
  check('خروج موفق کد ۰ است', /exit \/b 0\s*$/m.test(bat))
  check('goto :fail در تمام دروازه‌های خطا (حداقل ۶ مورد)', (bat.match(/goto :fail/g) ?? []).length >= 6, `count=${(bat.match(/goto :fail/g) ?? []).length}`)
}

section('برچسب‌ها و کنترل جریان (goto امن با CRLF)')
{
  const labels = [...bat.matchAll(/^:([a-z_]+)\s*$/gim)].map((m) => m[1])
  check('برچسب‌های مورد نیاز موجودند: freshdb و dbempty و dbdemo و afterdb و fail و statedata و noschema و nofile', ['freshdb', 'dbempty', 'dbdemo', 'afterdb', 'fail', 'statedata', 'noschema', 'nofile'].every((l) => labels.includes(l)), JSON.stringify(labels))
  const dup = labels.filter((l, i) => labels.indexOf(l) !== i)
  check('برچسب تکراری وجود ندارد', dup.length === 0, JSON.stringify(dup))
  const gotoTargets = [...bat.matchAll(/goto :([a-z_]+)/gi)].map((m) => m[1].toLowerCase())
  const missing = [...new Set(gotoTargets)].filter((t) => !labels.includes(t))
  check('همهٔ مقصدهای goto دارای برچسب هستند', missing.length === 0, JSON.stringify(missing))
  // a label line inside a parenthesized block is unreachable garbage — cmd
  // keeps parsing; v1.9.1 keeps every label at column 0 outside blocks
  const labelInsideBlock = (() => {
    let depth = 0
    for (const line of bat.split('\n')) {
      const opens = (line.match(/\(/g) ?? []).length
      const closes = (line.match(/\)/g) ?? []).length
      // a line that starts a label while depth > 0 = label inside a block
      if (depth > 0 && /^\s*:[a-z]/i.test(line)) return true
      depth += opens - closes
      if (depth < 0) depth = 0
    }
    return false
  })()
  check('هیچ برچسبی داخل بلوک پرانتزی نیست (goto پس از setlocal سالم است)', !labelInsideBlock)
}

// ===================== v1.9.1 functional sections =====================

section('dburl-from-path.mjs — مسیر خام (بدون کدگذاری) — hotfix 2 v1.9.2 (اجرا روی لینوکس)')
{
  // The helper runs on every platform — test it FOR REAL here.
  // v1.9.2 hotfix 2: the output is the RAW path (forward slashes, NO
  // percent-encoding). The v1.9.1 percent-encoding was based on the assumption
  // "Prisma percent-decodes the file: path" — DISPROVEN against Prisma
  // 6.19.2: `file:/tmp/Ho%21zor%20Plus/…` creates a LITERAL `Ho%21zor%20Plus`
  // directory, while the raw `file:/tmp/Ho!zor Plus/Installer (E2e)/…` lands
  // the file exactly where it belongs. Raw is batch-safe at every INSTALL.bat
  // use site (for-variable capture + top-level quoted lines; see the block
  // rule below) — and it is the only form Prisma and db-admin agree on.
  function runDbUrl(p: string) {
    return sh('node', ['scripts/dburl-from-path.mjs', p], {})
  }
  const cases: Array<{ input: string; expect: string; name: string }> = [
    { input: 'C:\\HozorPlus\\db\\custom.db', expect: 'file:C:/HozorPlus/db/custom.db', name: 'مسیر ساده: بک‌اسلش → اسلش' },
    { input: 'C:\\Some Folder\\HozorPlus\\db\\custom.db', expect: 'file:C:/Some Folder/HozorPlus/db/custom.db', name: 'مسیر با فاصله: خام (Prisma آن را decode نمی‌کند — اثبات‌شده)' },
    { input: 'C:\\Program Files (x86)\\HozorPlus\\db\\custom.db', expect: 'file:C:/Program Files (x86)/HozorPlus/db/custom.db', name: 'پرانتز: خام (جهت for-variable امن است — بسط پس از پارس بلوک)' },
    { input: 'C:\\Ho!zor Plus\\db\\custom.db', expect: 'file:C:/Ho!zor Plus/db/custom.db', name: 'علامت ! خام — با Delayed Expansion خاموش بی‌خطر' },
    { input: 'C:\\100%\\HozorPlus\\db\\custom.db', expect: 'file:C:/100%/HozorPlus/db/custom.db', name: 'علامت % خام (بسط تک‌پاس، بازاسکن نمی‌شود)' },
    { input: "C:\\a'b&c=d,e;f\\db\\custom.db", expect: "file:C:/a'b&c=d,e;f/db/custom.db", name: 'کاراکترهای خاص cmd خام — فقط در خطوط نقل‌قولی سطح‌بالا استفاده می‌شوند (قاعدهٔ بلوک پایین)' },
  ]
  for (const c of cases) {
    const r = runDbUrl(c.input)
    check(c.name, r.status === 0 && r.stdout.trim() === c.expect, `exit=${r.status} out=${JSON.stringify(r.stdout.trim())} expect=${JSON.stringify(c.expect)}`)
  }
  // missing argument → exit 2
  const noArg = sh('node', ['scripts/dburl-from-path.mjs'], {})
  check('بدون آرگومان: خروج ۲ (خطای کاربرد)', noArg.status === 2, `exit=${noArg.status}`)
  // non-ASCII (Persian) path → REFUSED with exit 1 (the installer refuses
  // it earlier with a clear message; the helper double-guards)
  const fa = sh('node', ['scripts/dburl-from-path.mjs', 'C:\\پوشهٔ برنامه\\db\\custom.db'], {})
  check('مسیر فارسی: رد می‌شود (خروج ۱، نه URL خراب)', fa.status === 1, `exit=${fa.status}`)
  // the output is ALWAYS pure ASCII (safe for the batch for /f capture)
  const asciiOut = runDbUrl('C:\\Some Folder (x86)!\\db\\custom.db')
  check('خروجی همیشه خالص ASCII است (برای for /f)', asciiOut.status === 0 && /^[\x20-\x7e]*$/.test(asciiOut.stdout.trim()), JSON.stringify(asciiOut.stdout))
  // the output never contains a double quote — the ONLY character that could
  // break the `set "DBURL=%%L"` capture (illegal in Windows file names anyway)
  check('خروجی هرگز " ندارد (تنها کاراکتری که set نقل‌قولی را می‌شکند)', asciiOut.status === 0 && !asciiOut.stdout.includes('"'), JSON.stringify(asciiOut.stdout))
}

section('نگهبان مسیر غیرASCII در INSTALL.bat (v1.9.1) + برچسب‌های goto (hotfix v1.9.2)')
{
  const guardAt = bat.indexOf('NON_ASCII_PATH')
  check('بررسی غیرASCII بودن مسیر با node انجام می‌شود (پیش از هر نوشتن)', guardAt >= 0)
  const guardSlice = bat.slice(0, guardAt)
  // the guard must run BEFORE stage 2 (npm install) — nothing may be written
  // from a path the installer cannot handle
  const npmInstallAt = bat.indexOf('call npm install')
  check('نگهبان قبل از نصب بسته‌ها اجرا می‌شود', guardAt >= 0 && npmInstallAt >= 0 && guardAt < npmInstallAt, `guard=${guardAt} npm=${npmInstallAt}`)

  // v1.9.2 hotfix: the failure handling must be GOTO LABELS (top-level echo,
  // where %ROOT% expands exactly), never a nested if-block — see the next
  // section for the why (the ")" paren-injection hazard).
  const nonasciiLabelAt = bat.search(/^:pathfail_nonascii\s*$/im)
  const unknownLabelAt = bat.search(/^:pathfail_unknown\s*$/im)
  check('شاخه‌های شکستِ نگهبان، برچسب goto هستند (:pathfail_unknown/:pathfail_nonascii)', nonasciiLabelAt > 0 && unknownLabelAt > 0)
  check('پس از نگهبان، انشعاب با goto تک‌خطی است (نه بلوک if تودرتو)', /if errorlevel 3 goto :pathfail_nonascii\nif errorlevel 1 goto :pathfail_unknown/.test(bat))
  check('ترتیب تست errorlevel: اول ۳ (غیرASCII) بعد ۱ — وگرنه ۳ در شاخهٔ ۱ می‌افتد', bat.indexOf('if errorlevel 3 goto :pathfail_nonascii') < bat.indexOf('if errorlevel 1 goto :pathfail_unknown'))

  // message assertions point at the LABEL section (top level), not a block
  const labelSlice = bat.slice(nonasciiLabelAt, nonasciiLabelAt + 900)
  check('پیام روشن به کاربر: پوشه را به مسیر انگلیسی ساده ببرد', /move the extracted folder to a simple English path/i.test(labelSlice))
  check('پیام خطا چیزی تغییر نداده را اعلام می‌کند (نصب ناقص نمی‌سازد)', /Nothing was changed yet/i.test(labelSlice))
  check('پس از پیام، توقف با کد خطا (نه ادامهٔ نصب)', /exit \/b 1/.test(labelSlice))
  check('مسیر واقعی در پیام دیده می‌شود (echo %ROOT% در سطح بالا)', /echo\s+%ROOT%/.test(labelSlice))
}

section('خطر تزریق پرانتز: هیچ echoمسیری داخل بلوک پرانتزی (hotfix v1.9.2)')
{
  // ROOT CAUSE (proven on a real windows runner, workflow scenario S10):
  // when a %-variable that can contain ")" (ROOT = install path, DBURL) is
  // expanded INSIDE a parenthesized batch block, the injected ")" CLOSES the
  // block early and re-associates the following ") else (" — a PASSED path
  // check (exit 0) then printed "could not be verified" and stopped the
  // install from C:\Ho!zor Plus\Installer (E2e).
  // Static rule: REM lines aside, no %ROOT% / %DBURL% / %~dp0 expansion may
  // appear on a line nested inside ( ) — top-level lines are exact and safe.
  const lines = bat.split('\n')
  let depth = 0
  const offenders: Array<[number, string]> = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const s = line.trim()
    if (!s || s.toUpperCase().startsWith('REM')) continue // REM lines are skipped by cmd's block scanner
    let inQ = false, opens = 0, closes = 0, j = 0
    while (j < line.length) {
      const c = line[j]
      if (c === '"') inQ = !inQ
      else if (!inQ) {
        if (c === '(') opens++
        else if (c === ')') closes++
        else if (c === '^' && j + 1 < line.length) j++ // escaped char
      }
      j++
    }
    if (depth > 0 && /%ROOT%|%DBURL%|%DATABASE_URL%|%~dp0/.test(line)) offenders.push([i + 1, s.slice(0, 80)])
    depth += opens - closes
  }
  check('هیچ بسط %ROOT%/%DBURL%/%DATABASE_URL%/%~dp0 داخل بلوک پرانتزی نیست (hotfix 2: URL خام همیشه در خطوط سطح‌بالای نقل‌قولی)', offenders.length === 0, offenders.map(([n, l]) => `line ${n}: ${l}`).join(' | '))
  check('ساختار بلوک‌ها متوازن است (عمق نهایی صفر)', depth === 0, `depth=${depth}`)
  // and the delayed-expansion rules from v1.9.1 still hold
  check('setlocal DisableDelayedExpansion سر فایل است', /^\s*setlocal DisableDelayedExpansion/m.test(bat))
  const noRem = bat.split('\n').filter((l) => !l.trim().toUpperCase().startsWith('REM')).join('\n')
  check('هیچ !VAR! تمدیدشده در فایل نیست (خطوط REM مستثنا)', !/![A-Z_][A-Z0-9_]*!/.test(noRem))
}

section('test-db-raw — مسیریابی SELECT صحیح (اصلاح ممیزی v1.9.0)')
{
  // v1.9.0 defect: SELECT went through $executeRawUnsafe → SQLite rejects
  // "Execute returned results" → exit 1 with EMPTY stdout → the CI assertions
  // silently passed. v1.9.1 routes row-returning statements automatically.
  const src = fs.readFileSync(path.resolve(__dirname, 'test-db-raw.mjs'), 'utf-8')
  check('دستورات نتیجه‌ده به $queryRawUnsafe می‌روند (نه $executeRawUnsafe)', /isRowReturning\(s\)/.test(src) && src.includes('queryRawUnsafe'))
  check('بازهٔ دستورات نتیجه‌ده: SELECT/WITH/PRAGMA/EXPLAIN/VALUES', /select\|with\|pragma\|explain\|values/i.test(src))
  check('هر خطا RAW_FAILED و خروج ۱ است (نه خروج بی‌صدای موفق)', src.includes("RAW_FAILED: ") && src.includes('process.exit(1)'))
  check('حالت --json برای دستورات نتیجه‌ده اعتبارسنجی می‌شود', src.includes('--json is only for row-returning'))
}

console.log('\n══════════════════════════════════════════')
console.log(`مجموعهٔ installer-bat: ${passed} تایید شد، ${failed} شکست خورد`)
if (failures.length) {
  console.log('شکست‌ها:')
  for (const f of failures) console.log('  ✘ ' + f)
}
console.log('══════════════════════════════════════════')
section('v1.9.3: backup before schema + data migrations after it + version stamp')
{
  // task 1.2/13/14: the upgrade order MUST be backup -> schema push ->
  // data migrations -> build/start; the installed version is stamped into
  // the database so the NEXT upgrade can report what it upgraded from.
  const idxBackup = batRaw.indexOf('db-admin.ts backup')
  const idxPush = batRaw.indexOf('prisma db push --skip-generate')
  const idxMig192 = batRaw.indexOf('migrate-v1.9.2.mjs up')
  const idxMig193 = batRaw.indexOf('migrate-v1.9.3.mjs up')
  const idxBuild = batRaw.indexOf('build-with-lock.js')
  check('stage 4b: a backup step exists BEFORE the schema push', idxBackup > 0 && idxBackup < idxPush)
  check('upgrade order: backup -> db push -> migrate v1.9.2 -> migrate v1.9.3 -> build', idxBackup < idxPush && idxPush < idxMig192 && idxMig192 < idxMig193 && idxMig193 < idxBuild)
  check('both migrations are errorlevel-checked (a failure stops the install)', /migrate-v1\.9\.2\.mjs up[\s\S]*?if errorlevel 1[\s\S]*?goto :fail/.test(batRaw) && /migrate-v1\.9\.3\.mjs up[\s\S]*?if errorlevel 1[\s\S]*?goto :fail/.test(batRaw))
  check('the db-file existence check uses goto (never a parenthesized block)', batRaw.includes('if not exist "%ROOT%\\db\\custom.db" goto :skipbackup'))
  check('the :skipbackup / :afterbackup labels are defined', batRaw.includes(':skipbackup') && batRaw.includes(':afterbackup'))
  check('the installed version is stamped after the db is initialized', batRaw.includes('db-admin.ts stamp-version') && batRaw.indexOf('db-admin.ts stamp-version') > idxPush)
  check('the PREVIOUS version is read before overwriting and shown to the user', batRaw.includes('PREV_VERSION=') && batRaw.includes('Upgraded from version:'))
  check('backup failure message forbids continuing without a valid backup', /backup FAILED[\s\S]*?STOPS here/.test(batRaw))
}

section('v1.10.2: MIGRATE-FIRST upgrade path (the REAL-upgrade fix)')
{
  // Root cause (proven by scripts/verify-upgrade-v1102.ts): `prisma db push`
  // on a v1.9.3 database WITH rows REFUSES to add the new UNIQUE constraint
  // Notification(userId, dedupeKey) to a non-empty table without
  // --accept-data-loss ("If there are existing duplicate values, this will
  // fail") — the installer never uses that flag, so the OLD order (push first)
  // ABORTED every real upgrade from v1.9.3 at stage 5. The versioned migrations
  // create that constraint SAFELY (existence-guarded), so the UPGRADE branch
  // runs them FIRST and converges the schema flaglessly afterwards; the FRESH
  // path keeps push-first (no rows → no warning) exactly as before.
  const pushes = [...batRaw.matchAll(/prisma db push --skip-generate/g)].map((m) => m.index ?? -1)
  const idxMig1100 = batRaw.indexOf('migrate-v1.10.0.mjs up')
  check('دو مسیر نصب با برچسب UPGRADE جدا شده‌اند', batRaw.includes('set "UPGRADE=1"') && batRaw.includes('set "UPGRADE="') && batRaw.includes('if not defined UPGRADE goto :pushfirst'))
  check('برچسب‌های شاخه‌ها موجودند (:pushfirst/:runmigrations/:afterschema)', batRaw.includes(':pushfirst') && batRaw.includes(':runmigrations') && batRaw.includes(':afterschema'))
  check('مسیر ارتقا: مهاجرت‌ها قبل از همگرانی schema (push دوم بعد از migrate v1.10.0)', pushes.length === 2 && idxMig1100 > 0 && idxMig1100 < (pushes[1] ?? -1), `pushes=${JSON.stringify(pushes)} mig1100=${idxMig1100}`)
  check('مسیر تازه: push اول قبل از مهاجرت‌ها (بدون تغییر نسبت به قبل)', pushes.length === 2 && pushes[0] < batRaw.indexOf('migrate-v1.9.2.mjs up'))
  check('push همگرانی ارتقا دروازهٔ خطا دارد (شکست = توقف نصب)', /\[5c\/8\][\s\S]*?prisma db push --skip-generate[\s\S]*?if errorlevel 1[\s\S]*?goto :fail/.test(batRaw))
  check('installer هرگز از --accept-data-loss استفاده نمی‌کند (فقط اشارهٔ مستندتی، نه فرمان)', !/db push[^\r\n]*--accept-data-loss/.test(batRaw) && !batRaw.replace(/REM[^\r\n]*/g, '').includes('db push --accept-data-loss'))
  check('توضیح ریشه‌ای مرتبهٔ ارتقا در INSTALL.bat مستند شده', /migrations run FIRST/.test(batRaw) && /existence-guarded/.test(batRaw))
}

process.exit(failed > 0 ? 1 : 0)
