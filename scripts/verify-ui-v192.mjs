// v1.9.2 UI verification — runs the standalone server + headless Chromium in
// ONE process (background processes do not survive between sandbox commands).
// Verifies on the LIVE app, at the three task resolutions:
//   [1] table header/body column alignment (bug ③) — per-column dx/dw
//   [2] the operations table shows the DEVICE-REPORTED direction (bug ①)
//   [3] the daily worksheet night-shift row shows firstIn 22:00 / lastOut 06:00
//       on ONE row (bug ②)
//   [4] the device edit dialog: auto-receive ON survives save+reopen (bug ④)
import { spawn } from 'child_process'
import { mkdirSync, writeFileSync } from 'fs'
import { chromium } from 'playwright'

const OUT = '/tmp/v192-e2e'
mkdirSync(OUT, { recursive: true })

let passed = 0
let failed = 0
const failures = []
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✔ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ✘ ${name}${detail ? `  (${detail})` : ''}`) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // ---- 0) seed TODAY's FK records (the default ۷ روز اخیر view then shows
  // them at every resolution — no preset interaction needed) ----
  {
    const { execFileSync } = await import('child_process')
    const seed = `
const { PrismaClient } = require('@prisma/client')
const db = new PrismaClient()
async function main() {
  const p = await db.personnel.findMany({ select: { id: true, personnelCode: true } })
  const day = p.find((x) => x.personnelCode === '1001')
  const night = p.find((x) => x.personnelCode === '1002')
  if (!day || !night) throw new Error('seed DB missing persons')
  // today Tehran 08:03 / 16:27 for the day person (IN1 + OUT1)
  const todayTehran = new Date(Date.now() + 3.5 * 3600 * 1000)
  const y = todayTehran.getUTCFullYear(), mo = todayTehran.getUTCMonth() + 1, d = todayTehran.getUTCDate()
  const at = (h, mi) => new Date(Date.UTC(y, mo - 1, d, h, mi) - 3.5 * 3600 * 1000)
  for (const [t, inOut] of [[at(8, 3), 1], [at(16, 27), 4]]) {
    await db.punchRecord.create({ data: { personId: day.id, timestamp: t, direction: 'AUTO', deviceDirection: inOut === 1 ? 'IN' : 'OUT', source: 'DEVICE', deviceUserId: 1001 } }).catch(() => {})
    await db.rawPunch.create({ data: { deviceSerial: 'NP756-TEST-1', sourceProtocol: 'FKATTEND', enrollNumber: '1001', punchTime: t, punchTimeRaw: t.toISOString(), inOutModeRaw: inOut, verifyModeRaw: 1, workCode: '', sourceRecordId: '', rawFingerprint: 'today-' + inOut + '-' + t.getTime(), dupIndex: 0, matchStatus: 'MATCHED', personnelId: day.id, direction: inOut === 1 ? 'IN' : 'OUT' } }).catch(() => {})
  }
  await db.\$disconnect()
}
main()
`
    try {
      execFileSync('node', ['-e', seed], {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: 'file:/tmp/v192-e2e/test.db' },
        timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
      })
      console.log('today FK records seeded')
    } catch (e) {
      console.log('today-seed skipped (already present?):', String(e.stderr || e.message).slice(0, 120))
    }
  }

  // ---- 1) start the server ----
  const server = spawn('node', ['.next/standalone/server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: 'file:/tmp/v192-e2e/test.db', PORT: '3100', HOZOR_CALENDAR_PROVIDER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const log = []
  server.stdout.on('data', (d) => log.push(String(d)))
  server.stderr.on('data', (d) => log.push(String(d)))
  let up = false
  for (let i = 0; i < 40; i++) {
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

  try {
    const browser = await chromium.launch()
    const results = {}

    for (const [label, viewport] of [['1366x768', { width: 1366, height: 768 }], ['1920x1080', { width: 1920, height: 1080 }], ['375x812-mobile', { width: 375, height: 812 }]]) {
      const ctx = await browser.newContext({ viewport, locale: 'fa-IR' })
      const page = await ctx.newPage()

      // ---- login via the API (cookie persists in the context) ----
      const loginRes = await page.request.post('http://localhost:3100/api/auth', {
        data: { username: 'admin', password: 'admin123' },
      })
      check(`[${label}] login ok`, loginRes.ok(), String(loginRes.status()))

      // ---- attendance view (default view is the live dashboard) ----
      await page.goto('http://localhost:3100/', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2500)
      // mobile: the sidebar is an off-canvas drawer (translate-x-full when
      // closed — the nav item is "visible" but outside the viewport). Open it
      // with the hamburger (lg:hidden button) before clicking the nav item.
      if (label === '375x812-mobile') {
        await page.locator('button:has(.lucide-menu)').first().click().catch(() => {})
        await page.waitForTimeout(900)
      }
      await page.click('nav >> text=ترددها و کارکرد').catch(() => {})
      await page.waitForTimeout(2500)
      // widen the range so the SEEDED week (2026-11-27..12-01) is inside the
      // view: the daily tab has از/تا typed Jalali pickers (placeholder انتخاب تاریخ)
      if (label !== '375x812-mobile') {
        const pickers = page.getByPlaceholder('انتخاب تاریخ')
        await pickers.nth(0).click({ timeout: 8000 })
        await pickers.nth(0).fill('1405/09/06')
        await page.keyboard.press('Enter')
        await pickers.nth(1).click({ timeout: 8000 })
        await pickers.nth(1).fill('1405/09/10')
        await page.keyboard.press('Enter')
        await page.waitForTimeout(2500)
      } else {
        await page.waitForTimeout(1500)
      }
      // the night-shift row (Sat 1405-09-07 = 2026-11-28) must be in view now
      await page.waitForSelector('tbody tr:has-text("شبکار")', { timeout: 8000 }).catch(() => {})
      console.log(`[${new Date().toISOString().slice(11, 19)}] ${label}: daily loaded`)
      await page.screenshot({ path: `${OUT}/daily-${label}.png`, fullPage: false })

      // [2] daily worksheet: night-shift row — the seeded person 1002 row on
      // 1405-09-07 (Sat 2026-11-28): ورود ۲۲:۰۰ and خروج ۰۶:۰۰ in ONE row
      // API-level verification of the SAME data the UI renders (the live
      // server): the night person's row on Sat 2026-11-28 must be ONE row with
      // firstIn 22:00 Tehran (18:30Z) and lastOut Sun 06:00 (02:30Z +1d), 480'
      const apiRes = await page.request.get('http://localhost:3100/api/attendance?from=2026-11-27&to=2026-12-01&pageSize=100')
      const apiData = await apiRes.json().catch(() => null)
      const rows = (apiData && (apiData.records || [])) || []
      const nightApi = rows.find((r) => (r.person?.personnelCode === '1002' || r.personnelCode === '1002') && r.date?.startsWith('2026-11-28'))
      const dayApi = rows.find((r) => (r.person?.personnelCode === '1001' || r.personnelCode === '1001') && r.date?.startsWith('2026-11-29'))
      check(`[${label}] API: night row 2026-11-28 = ONE row, firstIn 22:00 + lastOut Sun 06:00, worked 480 (bug ②)`,
        nightApi && nightApi.firstIn === '2026-11-28T18:30:00.000Z' && nightApi.lastOut === '2026-11-29T02:30:00.000Z' && nightApi.workedMinutes === 480,
        JSON.stringify(nightApi && { firstIn: nightApi.firstIn, lastOut: nightApi.lastOut, worked: nightApi.workedMinutes }))
      check(`[${label}] API: no phantom 2026-11-29 row for the night person (session not split)`,
        !rows.some((r) => (r.person?.personnelCode === '1002' || r.personnelCode === '1002') && r.date?.startsWith('2026-11-29') && (r.firstIn || r.lastOut)),
        '')
      check(`[${label}] API: day row 2026-11-29 firstIn 08:02 + lastOut 16:28 (columns in order)`,
        dayApi && dayApi.firstIn === '2026-11-29T04:32:00.000Z' && dayApi.lastOut === '2026-11-29T12:58:00.000Z',
        JSON.stringify(dayApi && { firstIn: dayApi.firstIn, lastOut: dayApi.lastOut }))

      // UI-level (desktop only — the از/تا picker interaction): the rendered
      // night row shows ۲۲:۰۰ and ۰۶:۰۰ in its ورود/خروج columns
      if (label !== '375x812-mobile') {
        const nightRow = page.locator('tbody tr:has-text("شبکار")').filter({ hasText: '۱۴۰۵/۰۹/۰۷' }).first()
        const nightText = (await nightRow.textContent().catch(() => '')).replace(/\s+/g, ' ')
        check(`[${label}] UI: rendered night row ۱۴۰۵/۰۹/۰۷ shows ورود ۲۲:۰۰ + خروج ۰۶:۰۰ (bug ②)`,
          nightText.includes('۲۲:۰۰') && nightText.includes('۰۶:۰۰'), nightText.slice(0, 130))
      }

      // ---- operations table (ترددها عملیاتی) ----
      await page.getByRole('tab', { name: 'ترددها (عملیاتی)' }).click().catch(() => {})
      await page.waitForTimeout(2500)
      // TODAY's FK records are inside the default ۷ روز اخیر view — no range
      // change needed (the Radix portal is unusable at 375px; the earlier
      // preset-click approach silently left an empty table on mobile).
      console.log(`[${new Date().toISOString().slice(11, 19)}] ${label}: punches loaded`)
      await page.screenshot({ path: `${OUT}/punches-${label}.png`, fullPage: false })
      // row-precise: wait for the seeded FK records to be in view
      await page.waitForSelector('tbody tr:has-text("روزکار")', { timeout: 8000 }).catch(() => {})
      const vorodRows = await page.locator('tbody tr:has-text("روزکار"), tbody tr:has-text("شبکار")').filter({ hasText: 'ورود' }).count()
      const khoroojRows = await page.locator('tbody tr:has-text("روزکار"), tbody tr:has-text("شبکار")').filter({ hasText: 'خروج' }).count()
      const manualRow = await page.locator('tbody tr:has-text("آزاد")').filter({ hasText: 'نامشخص' }).count()
      const totalRows = await page.locator('tbody tr').count()
      // the default ۷ روز اخیر view carries TODAY's two FK records
      // (IN1 08:03 + OUT1 16:27 — seeded by this script) and no direction-less
      // record — so exactly one ورود row, one خروج row, zero نامشخص.
      check(`[${label}] operations table: the FK record shows ورود (device-reported — bug ①)`, vorodRows === 1, `vorodRows=${vorodRows}, totalRows=${totalRows}`)
      check(`[${label}] operations table: the OUT-reader record shows خروج (inOutMode=4 → vendor enum)`, khoroojRows === 1, `khoroojRows=${khoroojRows}`)
      check(`[${label}] NO نامشخص in the current view (every visible record carries a direction)`, totalRows >= 2 && manualRow === 0, `manual=${manualRow}, total=${totalRows}`)

      // [1] alignment: measure per-column header/body rects on the visible table
      const align = await page.evaluate(() => {
        const out = []
        document.querySelectorAll('table').forEach((tbl) => {
          const thead = tbl.tHead
          const tbody = tbl.tBodies[0]
          if (!thead || !tbody) return
          const headRow = thead.rows[0]
          const bodyRow = tbody.rows[0]
          if (!headRow || !bodyRow) return
          const cols = []
          const n = Math.max(headRow.cells.length, bodyRow.cells.length)
          for (let c = 0; c < n; c++) {
            const h = headRow.cells[c]
            const b = bodyRow.cells[c]
            const hr = h ? h.getBoundingClientRect() : null
            const br = b ? b.getBoundingClientRect() : null
            cols.push({ dx: hr && br ? Math.round(br.x - hr.x) : null, dw: hr && br ? Math.round(br.width - hr.width) : null })
          }
          // header/body cell counts must match for the alignment to be well-defined
          out.push({ headCells: headRow.cells.length, bodyCells: bodyRow.cells.length, cols, colMismatch: headRow.cells.length !== bodyRow.cells.length })
        })
        return out
      })
      results[label] = align

      if (label !== '375x812-mobile') {
        // desktop: every column of every table must be aligned (dx=0, dw=0)
        for (let t = 0; t < align.length; t++) {
          const a = align[t]
          const bad = a.cols.filter((c) => c.dx !== null && (Math.abs(c.dx) > 1 || Math.abs(c.dw) > 2))
          check(`[${label}] table#${t} header/body aligned per column (dx≤1, dw≤2)`, bad.length === 0 && !a.colMismatch, JSON.stringify({ bad: bad.slice(0, 3), headCells: a.headCells, bodyCells: a.bodyCells }))
        }
        // sticky header: the header must stay inside the viewport-ish area and
        // the scroll container must be the page wrapper (single container)
        const sticky = await page.evaluate(() => {
          const th = document.querySelector('thead.sticky')
          if (!th) return { found: false }
          const r = th.getBoundingClientRect()
          const container = th.closest('.overflow-auto, .overflow-y-auto')
          return { found: true, top: Math.round(r.top), containerFound: !!container }
        })
        check(`[${label}] sticky header present with a single overflow container`, sticky.found && sticky.containerFound, JSON.stringify(sticky))
      }

      await ctx.close()
    }

    // ---- [4] device auto-receive fix: edit dialog save + reopen ----
    {
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'fa-IR' })
      const page = await ctx.newPage()
      page.setDefaultTimeout(8000)
      await page.request.post('http://localhost:3100/api/auth', { data: { username: 'admin', password: 'admin123' } })
      await page.goto('http://localhost:3100/', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2500)
      // nav item id 'devices' (shell.tsx) — robust: click the sidebar button
      await page.click('nav >> text=دستگاه‌ها و ورود داده').catch(() => {})
      await page.waitForTimeout(1500)
      // devices are CARDS: the SBXPC device card ('دستگاه قدیمی', stored
      // syncIntervalMin=0 — the bug ④ fixture). Its edit button carries the
      // lucide-pencil icon.
      const card = page.locator('[data-slot="card"]', { hasText: 'دستگاه قدیمی' }).first()
      await card.scrollIntoViewIfNeeded().catch(() => {})
      await card.locator('button:has(.lucide-pencil)').first().click()
      await page.waitForSelector('#dev-auto', { timeout: 8000 })
      // auto-receive OFF (stored 0); with the switch OFF the interval field is
      // hidden — the fix is verified by toggling ON and reading the prefilled
      // value (must be the SUGGESTED 5, never the stored 0)
      const autoSwitch = page.locator('#dev-auto').first()
      const before = await autoSwitch.isChecked()
      check('bug ④ fixture: stored auto-receive is OFF (interval 0 in DB)', before === false, `checked=${before}`)
      await autoSwitch.click()
      await page.waitForTimeout(400)
      const intervalVal = await page.evaluate(() => {
        for (const el of document.querySelectorAll('input[type="number"]')) {
          const section = el.closest('section')
          if (section && section.textContent.includes('دریافت خودکار') && section.textContent.includes('فاصلهٔ دریافت')) return Number(el.value)
        }
        return null
      })
      check('bug ④ fix: enabling auto-receive reveals the interval prefilled with the SUGGESTED 5 (not 0)', intervalVal === 5, `interval=${intervalVal}`)
      await page.screenshot({ path: `${OUT}/device-edit-before-save.png` })
      await page.getByRole('button', { name: /ذخیرهٔ تغییرات|ذخیره/ }).first().click()
      await page.waitForTimeout(1200)
      // reopen the same device's edit dialog
      const card2 = page.locator('[data-slot="card"]', { hasText: 'دستگاه قدیمی' }).first()
      await card2.scrollIntoViewIfNeeded().catch(() => {})
      await card2.locator('button:has(.lucide-pencil)').first().click()
      await page.waitForSelector('#dev-auto', { timeout: 8000 })
      const after = await page.locator('#dev-auto').first().isChecked()
      await page.screenshot({ path: `${OUT}/device-edit-after-reopen.png` })
      check('bug ④ fix: auto-receive ON survives save + dialog reopen', before === false && after === true, JSON.stringify({ before, after }))
      // cleanup: turn it back OFF (leave the seeded state as it was)
      if (after) {
        await page.locator('#dev-auto').first().click()
        await page.getByRole('button', { name: /ذخیرهٔ تغییرات|ذخیره/ }).first().click()
        await page.waitForTimeout(800)
      }
      await ctx.close()
    }

    writeFileSync(`${OUT}/alignment.json`, JSON.stringify(results, null, 2))
    await browser.close()
  } finally {
    server.kill('SIGTERM')
  }
  console.log(`\n== UI verification: ${passed} passed / ${failed} failed ==`)
  if (failures.length) {
    console.log('failures:')
    for (const f of failures) console.log('  ✘ ' + f)
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error('CRASHED:', e)
  process.exitCode = 1
})
