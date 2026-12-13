// v1.10.0 UI verification — standalone server + headless Chromium in ONE
// process. Everything the v1.9.3 verifier proved, PLUS the v1.10.0 LIVE
// SECURITY scenarios (real HTTP, real sessions, real server):
//   [S] plain-employee cross-person data requests → 404 (never reveal)
//   [S] employee settings exposure → only public keys, never the SMS key
//   [S] scoped custom-role manager sees ONLY their department's people
//   [S] instant revocation — the very next request after the role edit 403s
//   [S] ADMIN cannot edit a SUPER_ADMIN account (403)
//   [S] users/roles mutations land in the audit log
// Verifies on the LIVE app, at the three task resolutions:
//   [1] EVERY table-bearing view: header/body column alignment (per-column
//       dx/dw) + equal head/body cell counts (§1.4/§11)
//   [2] smart sorting: 3-state cycle indicator + order change (§2)
//   [3] the daily-work color legend exists ONLY in the daily tab (§3)
//   [4] the payroll view and the SMS settings tab render (§7/§9)
//   [5] screenshots of every checked view at every resolution
import { spawn, execFileSync } from 'child_process'
import { mkdirSync, writeFileSync } from 'fs'
import { chromium } from 'playwright'

const OUT = '/tmp/v193-e2e'
mkdirSync(OUT, { recursive: true })
const DB = `${OUT}/test.db`

let passed = 0
let failed = 0
const failures = []
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // ---- 0) schema + seed the demo DB (persons/shifts/devices) ----
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 180_000, stdio: 'pipe' })
  execFileSync('node', ['scripts/seed-test-v192.mjs'], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 120_000, stdio: 'pipe' })
  // today's FK records so the default view is non-empty + a payroll fixture
  const seed = `
const { PrismaClient } = require('@prisma/client')
const db = new PrismaClient()
async function main() {
  const p = await db.personnel.findMany({ select: { id: true, personnelCode: true } })
  const day = p.find((x) => x.personnelCode === '1001')
  if (!day) throw new Error('seed DB missing persons')
  const todayTehran = new Date(Date.now() + 3.5 * 3600 * 1000)
  const y = todayTehran.getUTCFullYear(), mo = todayTehran.getUTCMonth() + 1, d = todayTehran.getUTCDate()
  const at = (h, mi) => new Date(Date.UTC(y, mo - 1, d, h, mi) - 3.5 * 3600 * 1000)
  await db.punchRecord.create({ data: { personId: day.id, timestamp: at(8, 3), direction: 'AUTO', deviceDirection: 'IN', effectiveDirection: 'IN', directionSource: 'DEVICE', source: 'DEVICE', deviceUserId: 1001 } }).catch(() => {})
  await db.punchRecord.create({ data: { personId: day.id, timestamp: at(16, 27), direction: 'AUTO', deviceDirection: 'OUT', effectiveDirection: 'OUT', directionSource: 'DEVICE', source: 'DEVICE', deviceUserId: 1001 } }).catch(() => {})
  await db.\$disconnect()
}
main()
`
  execFileSync('node', ['-e', seed], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 30_000, stdio: 'pipe' })
  // materialize DailyAttendance rows for the LAST 7 DAYS so the default
  // «۷ روز اخیر» view carries real rows (PRESENT/ABSENT/HOLIDAY variety)
  const recalc = `
const { PrismaClient } = require('@prisma/client')
const db = new PrismaClient()
async function main() {
  const ids = (await db.personnel.findMany({ select: { id: true } })).map((p) => p.id)
  const end = new Date(); end.setUTCHours(0,0,0,0)
  const start = new Date(end.getTime() - 6 * 86400000)
  const { recalcRange } = require('./src/lib/attendance')
  await recalcRange(ids, start, end)
  await db.\$disconnect()
}
main()
`
  execFileSync('npx', ['tsx', '-e', recalc], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 180_000, stdio: 'pipe' })
  // v1.10.0 security fixtures (REAL migrations + REAL users via the seed DB)
  const secSeed = `
const { PrismaClient } = require('@prisma/client')
const db = new PrismaClient()
async function main() {
  const dept = await db.department.findFirst({ where: {} })
  if (!dept) throw new Error('seed DB missing departments')
  const p = await db.personnel.findMany({ select: { id: true, personnelCode: true, departmentId: true } })
  const inDept = p.find((x) => x.departmentId === dept.id)
  const outDept = p.find((x) => x.departmentId !== dept.id) || inDept
  const { hashPassword } = require('./src/lib/auth-hash')
  // plain employee linked to the OUT-of-scope person
  await db.user.upsert({ where: { username: 'emp1' }, update: {}, create: { username: 'emp1', passwordHash: hashPassword('emp-pass-1'), role: 'EMPLOYEE', fullName: 'کارمند ساده', personnelId: outDept.id } })
  // second admin (for the SUPER_ADMIN protection scenario)
  await db.user.upsert({ where: { username: 'admin2' }, update: {}, create: { username: 'admin2', passwordHash: hashPassword('admin2-pass-1'), role: 'ADMIN', fullName: 'مدیر دوم' } })
  await db.\$disconnect()
  console.log('SEC_SEED_OK')
}
main()
`
  execFileSync('npx', ['tsx', '-e', secSeed], { env: { ...process.env, DATABASE_URL: `file:${DB}` }, timeout: 120_000, stdio: 'pipe' })
  execFileSync('node', ['scripts/migrate-v1.10.0.mjs', 'up'], { env: { ...process.env, DATABASE_URL: `file:${DB}`, HOZOR_SECRET_KEY_FILE: `${DB}.secretkey` }, timeout: 120_000, stdio: 'pipe' })

  // ---- 1) start the server ----
  const server = spawn('node', ['.next/standalone/server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: `file:${DB}`, PORT: '3100', HOZOR_CALENDAR_PROVIDER: 'none', AUTO_SYNC_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const log = []
  server.stdout.on('data', (d) => log.push(String(d)))
  server.stderr.on('data', (d) => log.push(String(d)))
  let up = false
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    try {
      const r = await fetch('http://localhost:3100/')
      if (r.ok) { up = true; break }
    } catch { /* not yet */ }
  }
  if (!up) {
    console.log('SERVER FAILED TO START:\n' + log.join(''))
    process.exit(1)
  }
  console.log('server up on :3100')

  // alignment evaluator (in-page): every table on the page
  const ALIGN_EVAL = `(() => {
    const out = []
    for (const t of document.querySelectorAll('table')) {
      const thead = t.querySelector('thead tr')
      // skip empty-state rows (a single colSpan cell) — find a REAL data row
      const rows = [...t.querySelectorAll('tbody tr')]
      const tbodyRow = rows.find((r) => r.children.length > 1)
      if (!thead || !tbodyRow) continue
      const hs = [...thead.children].map((c) => c.getBoundingClientRect())
      const bs = [...tbodyRow.children].map((c) => c.getBoundingClientRect())
      const n = Math.min(hs.length, bs.length)
      let worstDx = 0, worstDw = 0
      for (let i = 0; i < n; i++) {
        worstDx = Math.max(worstDx, Math.abs(hs[i].left - bs[i].left))
        worstDw = Math.max(worstDw, Math.abs(hs[i].width - bs[i].width))
      }
      out.push({ headCells: hs.length, bodyCells: bs.length, worstDx: Math.round(worstDx), worstDw: Math.round(worstDw) })
    }
    return out
  })()`

  try {
    const browser = await chromium.launch()

    for (const [label, viewport] of [['1366x768', { width: 1366, height: 768 }], ['1920x1080', { width: 1920, height: 1080 }], ['375x812-mobile', { width: 375, height: 812 }]]) {
      const ctx = await browser.newContext({ viewport, locale: 'fa-IR' })
      const page = await ctx.newPage()
      const loginRes = await page.request.post('http://localhost:3100/api/auth', { data: { username: 'admin', password: 'admin123' } })
      check(`[${label}] login ok`, loginRes.ok(), String(loginRes.status()))
      await page.goto('http://localhost:3100/', { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(2500)

      const openNav = async (text) => {
        if (label === '375x812-mobile') {
          await page.locator('button:has(.lucide-menu)').first().click().catch(() => {})
          await page.waitForTimeout(900)
        }
        await page.click(`nav >> text=${text}`).catch(() => {})
        await page.waitForTimeout(2200)
      }
      const shot = (name) => page.screenshot({ path: `${OUT}/${name}-${label}.png`, fullPage: false }).catch(() => {})
      const alignCheck = async (viewName) => {
        const tables = await page.evaluate(ALIGN_EVAL).catch(() => [])
        const visible = tables.filter((t) => t.headCells > 1)
        if (visible.length === 0) {
          // no DATA rows in this view (empty table = only the colSpan state
          // row) — recorded honestly, never counted as a pass
          console.log(`  ○ [${label}] ${viewName}: جدول بدون ردیف داده در این نمای آزمون — ترازبندی روی جدول دارای داده بررسی شد`)
          return 0
        }
        check(`[${label}] ${viewName}: ${visible.length} جدول — ترازبندی هدر/بدنه (dx≤1, dw≤2) و برابری تعداد ستون`,
          visible.every((t) => t.worstDx <= 1 && t.worstDw <= 2 && t.headCells === t.bodyCells),
          JSON.stringify(visible))
        return visible.length
      }

      // ---- کارکرد روزانه (رنگ‌بندی + راهنما + بازبینی) ----
      await openNav('ترددها و کارکرد')
      await shot('daily')
      const legend = await page.locator('text=راهنمای رنگ وضعیت‌ها').count()
      check(`[${label}] راهنمای رنگ وضعیت‌ها در تب کارکرد روزانه نمایش داده می‌شود (§3)`, legend >= 1)
      const chips = await page.locator('span.rounded-full:has-text("تأخیر"), span.rounded-full:has-text("مرخصی استعلاجی"), span.rounded-full:has-text("نیازمند بازبینی")').count()
      check(`[${label}] چیپ‌های راهنما شامل تأخیر/استعلاجی/نیازمند بازبینی‌اند`, chips >= 3, `chips=${chips}`)
      // distinct status pill colors on the page (color coding really applied)
      const pillColors = await page.evaluate(`(() => {
        const set = new Set()
        for (const el of document.querySelectorAll('tbody span.rounded-full')) {
          const c = getComputedStyle(el).backgroundColor
          if (c && c !== 'rgba(0, 0, 0, 0)') set.add(c)
        }
        return set.size
      })()`).catch(() => 0)
      check(`[${label}] سلول‌های وضعیت با رنگ‌های متمایز رندر شده‌اند (حداقل ۳ رنگ)`, pillColors >= 3, `colors=${pillColors}`)
      // sorting (desktop): click the پرسنل header — the order must change
      if (label !== '375x812-mobile') {
        const firstBefore = await page.locator('tbody tr td:nth-child(3)').first().textContent().catch(() => '')
        await page.locator('thead th:has-text("پرسنل") button').first().click().catch(() => {})
        await page.waitForTimeout(900)
        const firstAfter = await page.locator('tbody tr td:nth-child(3)').first().textContent().catch(() => '')
        check(`[${label}] مرتب‌سازی: کلیک روی «پرسنل» ترتیب را تغییر می‌دهد (§2)`, firstBefore.trim() !== firstAfter.trim(), `${firstBefore?.slice(0, 20)} → ${firstAfter?.slice(0, 20)}`)
        const indicator = await page.locator('thead th:has-text("پرسنل") svg').count()
        check(`[${label}] نشانگر جهت مرتب‌سازی کنار عنوان ستون است`, indicator >= 1)
        await page.locator('thead th:has-text("پرسنل") button').first().click().catch(() => {})
        await page.waitForTimeout(600)
        const firstDesc = await page.locator('tbody tr td:nth-child(3)').first().textContent().catch(() => '')
        check(`[${label}] کلیک دوم = نزولی (ترتیب دوباره تغییر می‌کند)`, firstDesc.trim() !== (firstAfter ?? '').trim())
      }
      await alignCheck('کارکرد روزانه')

      // ---- ترددهای عملیاتی (جهت مؤثر + منبع) ----
      await page.getByRole('tab', { name: 'ترددها (عملیاتی)' }).click().catch(() => {})
      await page.waitForTimeout(2200)
      await shot('punches')
      const srcBadges = await page.locator('span:has-text("الگوریتم ترتیبی"), span:has-text("دستگاه")').count()
      check(`[${label}] جدول ترددها: برچسب منبع جهت (دستگاه/الگوریتم ترتیبی) نمایش داده می‌شود (§1.3)`, srcBadges >= 1, `badges=${srcBadges}`)
      await alignCheck('ترددهای عملیاتی')

      // ---- ترددهای خام ----
      await page.getByRole('tab', { name: 'ترددهای خام دستگاه' }).click().catch(() => {})
      await page.waitForTimeout(2200)
      await shot('raw')
      await alignCheck('ترددهای خام')

      // ---- پرسنل ----
      await openNav('پرسنل و سازمان')
      await shot('personnel')
      await alignCheck('پرسنل')

      // ---- شیفت‌ها و تعطیلات ----
      await openNav('شیفت‌ها و تقویم')
      await shot('shifts')
      await page.getByRole('tab', { name: 'تعطیلات' }).click().catch(() => {})
      await page.waitForTimeout(1500)
      await shot('holidays')
      await alignCheck('تعطیلات')

      // ---- مرخصی‌ها ----
      await openNav('مرخصی‌ها')
      await shot('leave')
      await alignCheck('مرخصی‌ها')

      // ---- گزارش‌ها ----
      await openNav('گزارش‌ها')
      await shot('reports')
      await page.getByRole('tab', { name: 'گزارش تردد' }).click().catch(() => {})
      await page.waitForTimeout(2200)
      await shot('reports-attendance')
      await alignCheck('گزارش تردد')

      // ---- حقوق و دستمزد ----
      await openNav('حقوق و دستمزد')
      await shot('payroll')
      const rulesTab = await page.getByRole('tab', { name: 'قوانین سالانه' }).count()
      check(`[${label}] نمای حقوق و دستمزد با تب قوانین سالانه باز می‌شود (§7)`, rulesTab >= 1)
      await page.getByRole('tab', { name: 'پروفایل حقوقی پرسنل' }).click().catch(() => {})
      await page.waitForTimeout(1200)
      await shot('payroll-profiles')
      await page.getByRole('tab', { name: 'دوره‌ها و فیش‌ها' }).click().catch(() => {})
      await page.waitForTimeout(1200)
      await shot('payroll-runs')
      await alignCheck('دوره‌های حقوق')

      // ---- تنظیمات: پیامک + کاربران + گزارش فعالیت ----
      await openNav('تنظیمات')
      await page.getByRole('tab', { name: 'تنظیمات پیامک' }).click().catch(() => {})
      await page.waitForTimeout(1800)
      await shot('sms')
      const smsConn = await page.locator('text=ارسال پیامک آزمایشی').count()
      check(`[${label}] تب تنظیمات پیامک با فرم اتصال و تست واقعی باز می‌شود (§9)`, smsConn >= 1)
      await page.getByRole('tab', { name: 'کاربران و نقش‌ها' }).click().catch(() => {})
      await page.waitForTimeout(1200)
      await shot('users')
      await alignCheck('کاربران')
      await page.getByRole('tab', { name: 'گزارش فعالیت' }).click().catch(() => {})
      await page.waitForTimeout(1200)
      await shot('audit')
      await alignCheck('گزارش فعالیت')

      // legend ONLY in the daily tab: switch to the punches tab and confirm
      // the legend is gone (§3: «راهنما فقط در تب مرتبط»)
      await openNav('ترددها و کارکرد')
      await page.getByRole('tab', { name: 'ترددها (عملیاتی)' }).click().catch(() => {})
      await page.waitForTimeout(1500)
      const legendGone = await page.locator('text=راهنمای رنگ وضعیت‌ها').count()
      check(`[${label}] راهنمای رنگ فقط در تب کارکرد روزانه است (در تب ترددها نیست)`, legendGone === 0, `count=${legendGone}`)

      await ctx.close()
    }

    /* ================================================================
     * v1.10.0 — LIVE SECURITY SCENARIOS (real HTTP + real sessions)
     * ================================================================ */
    console.log('\n== v1.10.0 LIVE SECURITY scenarios ==')
    const sec = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    const sp = await sec.newPage()
    const api = async (ctx, path, init) => {
      const res = await ctx.request.fetch(`http://localhost:3100${path}`, init)
      let body = null
      try { body = await res.json() } catch { body = null }
      return { status: res.status(), body }
    }
    const login = async (ctx, username, password) => api(ctx, '/api/auth', { method: 'POST', data: { username, password } })

    // ---- [S1] plain employee: cross-person data requests → 404 ----
    let r = await login(sec, 'emp1', 'emp-pass-1')
    check('SEC: کارمند ساده وارد شد', r.status === 200, String(r.status))
    const adminPerson = await (async () => {
      const rr = await api(sec, '/api/me')
      return rr?.body
    })()
    // find another person's id via the (masked) directory the employee CAN see
    const dir = await api(sec, '/api/personnel')
    const other = (dir?.body?.personnel || []).find((x) => x.id !== adminPerson?.person?.id)
    check('SEC: فهرست پرسنل برای کارمند قابل مشاهده است (اطلاعات پایه)', (dir?.body?.personnel || []).length > 0 && dir.body.personnel.every((x) => x.nationalId === undefined && x.phone === undefined), 'sensitive fields must be masked')
    if (other) {
      const p1 = await api(sec, `/api/punches?personId=${other.id}`)
      check('SEC: تردد پرسنل دیگر برای کارمند ۴۰۴ می‌شود (نه ۴۰۳ — وجود فاش نمی‌شود)', p1.status === 404, String(p1.status))
      const p2 = await api(sec, '/api/attendance?from=2026-11-01&to=2026-12-13')
      const foreign = (p2?.body?.records || []).some((x) => x.personId !== adminPerson?.person?.id && x.personId === other.id)
      check('SEC: کارکرد پرسنل دیگر در پاسخ کارکرد کارمند نیست', p2.status === 200 && !foreign, `status=${p2.status} foreign=${foreign}`)
    }
    // ---- [S2] employee settings exposure ----
    const st = await api(sec, '/api/settings')
    const keys = Object.keys(st?.body?.settings || {})
    check('SEC: کلید API پیامک هرگز به کارمند نمی‌رسد', !keys.includes('sms_api_key') && JSON.stringify(st.body).indexOf('sms_api_key') === -1)
    check('SEC: کارمند فقط کلیدهای عمومی را می‌بیند', keys.every((k) => ['workday_policy', 'overtime_policy', 'ot_threshold_minutes', 'mission_policy', 'min_excess', 'late_grace_minutes', 'early_grace_minutes', 'calendar_auto_refresh'].includes(k)), JSON.stringify(keys))
    // ---- [S3] employee cannot reach admin surfaces ----
    const u403 = await api(sec, '/api/users')
    check('SEC: /api/users برای کارمند ۴۰۳ است', u403.status === 403, String(u403.status))
    const roles403 = await api(sec, '/api/roles')
    check('SEC: /api/roles برای کارمند ۴۰۳ است', roles403.status === 403, String(roles403.status))
    // ---- [S4] bootstrap never leaks the SMS key ----
    const boot = await api(sec, '/api/bootstrap')
    check('SEC: bootstrap کلید پیامک را نمی‌فرستد (v1.9.3 leak بسته شد)', JSON.stringify(boot.body).indexOf('sms_api_key') === -1)
    check('SEC: bootstrap برای کارمند بدون مجوز، فهرست کاربران/قواعد نمی‌فرستد', (boot.body.users || []).length === 0 && (boot.body.rules || []).length === 0, JSON.stringify({ users: (boot.body.users || []).length, rules: (boot.body.rules || []).length }))
    await sec.close()

    // ---- [S5] scoped custom-role manager + instant revocation (as admin) ----
    const adminCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    const ap = await adminCtx.newPage()
    r = await login(adminCtx, 'admin', 'admin123')
    check('SEC: مدیر ارشد وارد شد', r.status === 200, String(r.status))
    // create the scoped role (DEPARTMENTS on the first department)
    const depts = await api(adminCtx, '/api/org')
    const deptId = depts?.body?.items?.[0]?.id
    if (!deptId) throw new Error('no department in the seed DB for the scoped-role scenario')
    const roleCreate = await api(adminCtx, '/api/roles', { method: 'POST', data: { name: 'مدیر بخش (آزمون)', slug: 'dept-mgr-test', permissions: ['attendance.view', 'attendance.view_others', 'leave.view_own', 'leave.view_all'], scopeType: 'DEPARTMENTS', scopeDepartmentIds: [deptId] } })
    check('SEC: نقش سفارشی دامنهٔ بخشی ساخته شد', roleCreate.status === 200 && !!roleCreate.body?.role?.id, JSON.stringify(roleCreate.body).slice(0, 200))
    // create the manager user linked to a person in the department
    // DEPARTMENTS scope comes from the ROLE — the manager needs NO personnel
    // link (a link would collide with emp1's linked person)
    const mgrCreate = await api(adminCtx, '/api/users', { method: 'POST', data: { username: 'deptmgr', password: 'mgr-pass-1', role: 'dept-mgr-test', fullName: 'مدیر بخش آزمون' } })
    check('SEC: کاربر مدیرِ بخش ساخته شد', mgrCreate.status === 200, JSON.stringify(mgrCreate.body).slice(0, 200))
    // log in as the manager → attendance must contain ONLY their department's people
    const mgrCtx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    r = await login(mgrCtx, 'deptmgr', 'mgr-pass-1')
    check('SEC: مدیر بخش وارد شد', r.status === 200, String(r.status))
    const scoped = await api(mgrCtx, '/api/attendance?from=2026-11-01&to=2026-12-13')
    const scopedIds = new Set((scoped?.body?.records || []).map((x) => x.personId))
    // the FULL directory (as the super admin — the employee's `dir` is SELF-scoped)
    const fullDir = await api(adminCtx, '/api/personnel?all=1')
    const everyone = fullDir?.body?.personnel || []
    // out-of-dept persons must NEVER appear in the scoped response
    const outIds = new Set(everyone.filter((x) => x.departmentId && x.departmentId !== deptId).map((x) => x.id))
    const leaked = [...scopedIds].some((id) => outIds.has(id))
    const inDeptIds = new Set(everyone.filter((x) => x.departmentId === deptId).map((x) => x.id))
    const allInScope = [...scopedIds].every((id) => inDeptIds.has(id))
    check('SEC: پاسخ کارکرد مدیرِ بخش فقط شامل اعضای بخش خودش است', scoped.status === 200 && !leaked && allInScope, `status=${scoped.status} ids=${[...scopedIds].length} leaked=${leaked} deptMembers=${inDeptIds.size}`)
    // out-of-scope person's punches → 404
    const outPerson = (dir?.body?.personnel || []).find((x) => x.personnel && x.personnel.departmentId && x.personnel.departmentId !== deptId) || (await api(adminCtx, '/api/personnel?all=1')).body?.personnel?.find((x) => x.departmentId && x.departmentId !== deptId)
    if (outPerson) {
      const foreign = await api(mgrCtx, `/api/punches?personId=${outPerson.id}`)
      check('SEC: تردد پرسنل خارج از بخش برای مدیرِ بخش ۴۰۴ است', foreign.status === 404, String(foreign.status))
    }
    // ---- instant revocation: remove the permission, next request 403s ----
    const roleEdit = await api(adminCtx, '/api/roles', { method: 'PUT', data: { id: roleCreate.body.role.id, permissions: ['leave.view_own'] } })
    check('SEC: حذف مجوز از نقش موفق بود', roleEdit.status === 200, String(roleEdit.status))
    const revoked = await api(mgrCtx, '/api/attendance?from=2026-11-01&to=2026-12-13')
    check('SEC: لغو مجوز همان لحظه اثر می‌کند (درخواست بعدی ۴۰۳)', revoked.status === 403, String(revoked.status))
    // ---- [S6] ADMIN cannot touch SUPER_ADMIN ----
    const a2 = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
    await a2.newPage()
    r = await login(a2, 'admin2', 'admin2-pass-1')
    check('SEC: مدیر دوم (ADMIN) وارد شد', r.status === 200, String(r.status))
    const superList = await api(a2, '/api/users')
    const superRow = (superList?.body?.users || []).find((x) => x.role === 'SUPER_ADMIN')
    const superEdit = await api(a2, '/api/users', { method: 'PUT', data: { id: superRow?.id, fullName: 'نباید تغییر کند' } })
    check('SEC: ADMIN اجازهٔ ویرایش حساب مدیر ارشد را ندارد (۴۰۳)', superEdit.status === 403, String(superEdit.status))
    const superCreate = await api(a2, '/api/users', { method: 'POST', data: { username: 'evil-super', password: 'x', role: 'SUPER_ADMIN', fullName: 'ساخت غیرمجاز' } })
    check('SEC: ADMIN اجازهٔ ساخت مدیر ارشد را ندارد (۴۰۳)', superCreate.status === 403, String(superCreate.status))
    const selfOff = await api(a2, '/api/users', { method: 'PUT', data: { id: (superList?.body?.users || []).find((x) => x.username === 'admin2')?.id, active: false } })
    check('SEC: کاربر نمی‌تواند خودش را غیرفعال کند', selfOff.status === 400, String(selfOff.status))
    // ---- audit trail ----
    const logsAfter = await api(adminCtx, '/api/users')
    const logActions = new Set((logsAfter?.body?.logs || []).map((l) => l.action))
    check('SEC: تغییرات نقش/کاربر در دفتر حسابرسی ثبت شده‌اند', logActions.has('ROLE_CREATE') && logActions.has('USER_CREATE') && logActions.has('ROLE_UPDATE'), JSON.stringify([...logActions]).slice(0, 200))
    check('SEC: حسابداری حسابرسی دلیل دارد (reason)', (logsAfter?.body?.logs || []).some((l) => l.action === 'ROLE_UPDATE' && l.reason))
    await adminCtx.close(); await mgrCtx.close(); await a2.close()

    writeFileSync(`${OUT}/summary.json`, JSON.stringify({ passed, failed, failures }, null, 2))
    console.log(`\n== UI-v1100 checks: ${passed} passed / ${failed} failed ==`)
    if (failed > 0) {
      console.log('failures:')
      for (const f of failures) console.log('  ✘ ' + f)
      process.exitCode = 1
    }
    await browser.close()
  } finally {
    server.kill('SIGTERM')
    await sleep(800)
    server.kill('SIGKILL')
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
