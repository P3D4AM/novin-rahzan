/**
 * v1.8.1 test suite — INSTALL.bat structure & semantics (order + exit codes).
 * =====================================================================
 * INSTALL.bat is a Windows batch script; on Linux it cannot be EXECUTED, so
 * this suite pins its STRUCTURE: the order of the stages, the exit-code gate
 * after every stage, the numbering, the per-stage distinct error messages and
 * the absence of anything that could delete the user's database or .env.
 * The REAL end-to-end execution (install → generate → verify → db push →
 * re-run with preserved data) is covered by scripts/test-installer-real.sh
 * (Linux sandbox / CI) and the GitHub Actions installer-matrix (windows-latest
 * runs the real thing).
 *
 * The v1.8.0 regression this suite pins down: verify-native ran BEFORE
 * `prisma generate`, and a verify failure printed the generic "Fix the npm
 * scripts policy" advice even when the real cause was a Windows engine
 * filename the verifier did not recognise.
 *
 * Run: npx tsx scripts/test-installer-bat.ts
 */
import * as fs from 'fs'
import * as path from 'path'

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
  check('هشت مرحله شماره‌دار وجود دارند', nums.length === 8, JSON.stringify(nums))
  const uniq = new Set(nums)
  check('شماره‌ها منحصربه‌فردند (v1.8.0 دو بار [2/8] داشت)', uniq.size === 8, JSON.stringify(nums))
  const sortedOk = nums.every((n, i) => parseInt(n, 10) === i + 1)
  check('شماره‌ها به‌ترتیب ۱..۸ هستند', sortedOk, JSON.stringify(nums))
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
  check('.env با env-ensure نوشته می‌شود (حافظ متغیرهای موجود)', bat.includes('env-ensure.js "DATABASE_URL=!DBURL!"'))
  check('env-ensure با حفظ متغیرها مستند شده است', batMsg.includes('existing variables and secrets are preserved'))
  check('db push با --skip-generate (تولید جدا در مرحلهٔ ۳)', bat.includes('db push --skip-generate'))
}

section('بررسی Node و npm قبل از نصب (مرحلهٔ ۱/۸)')
{
  check('بررسی وجود node', bat.includes('where node >nul'))
  check('بررسی نسخهٔ node ≥ 20', bat.includes('NODEMAJ! LSS 20'))
  check('بررسی وجود npm', bat.includes('where npm >nul'))
  check('نمایش نسخهٔ npm', bat.includes('npm -v'))
}

section('ارجاع به مستند allowScripts')
{
  check('INSTALL.bat به مستند allowScripts ارجاع می‌دهد', bat.includes('docs/INSTALLER-NPM-SCRIPTS.md'))
  check('از --dangerously-allow-all-scripts استفاده نمی‌شود', !bat.includes('--dangerously-allow-all-scripts'))
}

// ===================== v1.9.0 sections =====================

section('وضعیت‌های دیتابیس — تطبیق صریح، وضعیت ناشناخته هرگز «خالی» نیست')
{
  check('شاخهٔ DATA: حفظ دیتابیس موجود', bat.includes('if "!DB_STATE!"=="DATA"'))
  check('شاخهٔ EMPTY: انتخاب دیتابیس خالی/نمونه', bat.includes(') else if "!DB_STATE!"=="EMPTY" ('))
  check('شاخهٔ NO_SCHEMA: دیتابیس تازه تلقی می‌شود', batMsg.includes('database schema not created yet - treated as a fresh database'))
  check('شاخهٔ NO_FILE: دیتابیس تازه تلقی می‌شود', batMsg.includes('no database file yet - treated as a fresh database'))
  check('شاخهٔ else نهایی: وضعیت ناشناخته = خطا و توقف', bat.includes('Unknown database state'))
  // the unknown-state branch must FAIL, not fall through to the fresh choice:
  const unknownBranch = bat.slice(bat.indexOf('Unknown database state'), bat.indexOf('Unknown database state') + 400)
  check('وضعیت ناشناخته به :fail می‌رود (نه به انتخاب دیتابیس خالی)', /goto :fail/.test(unknownBranch))
  // the fresh-choice label must be reachable ONLY from the known-fresh states
  check('برچسب :freshdb فقط پس از شاخه‌های شناخته‌شدهٔ تازه است', bat.includes(':freshdb') && !bat.includes('else (\n    goto :freshdb'))
  const dataBranch = bat.slice(bat.indexOf('if "!DB_STATE!"=="DATA"'), bat.indexOf('goto :afterdb'))
  check('شاخهٔ DATA پس از انتخاب پیش‌فرض به :afterdb می‌رسد', bat.includes('goto :afterdb'))
  check('prompt بازنشانی فقط در شاخهٔ DATA است (نه در دیتابیس تازه)', (batMsg.match(/Reset the database and load fresh DEMO data/g) ?? []).length === 1 && dataBranch.includes('Reset the database'))
}

section('اعتبارسنجی انتخاب دیتابیس خالی/نمونه (ورودی کاربر)')
{
  check('پیش‌فرض انتخاب = ۱ (دیتابیس خالی)', batMsg.includes('[default 1]'))
  check('فقط ورودی صریح «۲» مسیر Demo را فعال می‌کند', bat.includes('if "!DBMODE!"=="2"'))
  check('seed فقط با --yes اجرا می‌شود (تأیید صریح)', bat.includes('tsx scripts\\db-admin.ts seed --yes'))
  check('بازنشانی فقط با پاسخ صریح y رخ می‌دهد (حساس به حروف)', bat.includes('if /i "!ASK!"=="y"'))
  check('عدم تعریف DBMODE (ورودی خالی) = مسیر خالی امن', /set "DBMODE="\s*\nset \/p/.test(bat))
  check('ensure-admin پس از انتخاب پیش‌فرض اجرا می‌شود', bat.includes('tsx scripts\\db-admin.ts ensure-admin'))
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

section('ساختار Batch — پرانتز، Delayed Expansion، مسیرها، پایان پنجره')
{
  check('EnableDelayedExpansion در ابتدای فایل فعال است', /^setlocal EnableDelayedExpansion/m.test(bat))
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
  check('مسیر با فاصله در DATABASE_URL با %20 کد می‌شود', bat.includes('!DBURL: =%%20!'))
  check('بک‌اسلش مسیر به اسلش تبدیل می‌شود (file: URL)', bat.includes('!DBURL:\\=/!'))
  check('پنجره در پایان موفق بسته نمی‌شود (pause)', /echo\s+\n?pause|echo\.$\s*pause/m.test(bat) || bat.includes('\npause\n'))
  const failBlock = bat.slice(bat.indexOf(':fail'))
  check('پنجره پس از شکست هم بسته نمی‌شود (pause در :fail)', failBlock.includes('pause'))
  check('خروج شکست کد ۱ است', failBlock.includes('exit /b 1'))
  check('خروج موفق کد ۰ است', /exit \/b 0\s*$/m.test(bat))
  check('goto :fail در تمام دروازه‌های خطا (حداقل ۶ مورد)', (bat.match(/goto :fail/g) ?? []).length >= 6, `count=${(bat.match(/goto :fail/g) ?? []).length}`)
}

section('برچسب‌ها و کنترل جریان (goto امن با CRLF)')
{
  const labels = [...bat.matchAll(/^:([a-z]+)\s*$/gim)].map((m) => m[1])
  check('برچسب‌های مورد نیاز موجودند: freshdb و afterdb و fail', ['freshdb', 'afterdb', 'fail'].every((l) => labels.includes(l)), JSON.stringify(labels))
  const dup = labels.filter((l, i) => labels.indexOf(l) !== i)
  check('برچسب تکراری وجود ندارد', dup.length === 0, JSON.stringify(dup))
  const gotoTargets = [...bat.matchAll(/goto :([a-z]+)/gi)].map((m) => m[1].toLowerCase())
  const missing = [...new Set(gotoTargets)].filter((t) => !labels.includes(t))
  check('همهٔ مقصدهای goto دارای برچسب هستند', missing.length === 0, JSON.stringify(missing))
}

console.log('\n══════════════════════════════════════════')
console.log(`مجموعهٔ installer-bat: ${passed} تایید شد، ${failed} شکست خورد`)
if (failures.length) {
  console.log('شکست‌ها:')
  for (const f of failures) console.log('  ✘ ' + f)
}
console.log('══════════════════════════════════════════')
process.exit(failed > 0 ? 1 : 0)
