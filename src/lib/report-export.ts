/**
 * v1.10.0 (§8) — UNIFIED REPORT EXPORT STANDARD (استاندارد واحد خروجی گزارش‌ها).
 * =====================================================================
 * ONE place builds every Excel file (تردد punch-level / کارکرد / حقوق) and
 * defines the print data contract. EVERY report gets, by construction:
 *
 *   * RTL worksheet (workbook rightToLeft view);
 *   * Persian font (Vazirmatn family name embedded in cell styles);
 *   * a report HEADER block: org name, report title, Jalali generation date,
 *     Jalali range, row count, acting user;
 *   * a styled HEADER ROW (dark fill, white text, frozen below);
 *   * explicit COLUMN WIDTHS (no truncated columns);
 *   * Persian labels for every status/direction enum (no PRESENT/IN in cells);
 *   * status CELL COLORS identical to the UI badges (exact fills from
 *     src/lib/day-status.ts);
 *   * an embedded COLOR LEGEND sheet listing every state + its color — the
 *     file is self-describing;
 *   * a footer note row.
 *
 * The old per-route export functions (reports/route.ts, payroll/export) used
 * Gregorian ISO strings, raw English enums and no styling — see
 * docs/AUDIT-v1.10.0.md G1..G3.
 */

import { formatJalaliMarker } from '@/lib/time'

export interface ExportColumn {
  key: string
  /** Persian column title */
  fa: string
  /** width in Excel chars */
  width: number
  /** 'text' | 'status' | 'number' | 'time' */
  kind?: 'text' | 'status' | 'number' | 'time'
}

export interface ExportCell {
  [key: string]: unknown
}

export interface BuildWorkbookInput {
  orgName: string
  reportTitle: string
  /** Jalali range string (e.g. «۱۴۰۵/۰۹/۰۱ تا ۱۴۰۵/۰۹/۳۰») */
  rangeLabel: string
  /** acting user's display name (who generated the file) */
  actingUser: string
  sheetName: string
  columns: ExportColumn[]
  rows: ExportCell[]
  /** status key per row → cell color from day-status (column key 'status') */
  statusOf: (row: ExportCell) => string | null
  /** optional per-cell override fill (key → hex ARGB) */
  cellFill?: (row: ExportCell, key: string) => string | null
  /** extra note lines for the footer */
  notes?: string[]
  /** optional extra summary rows sheet (e.g. totals) */
  summaryRows?: Array<{ label: string; value: string }>
}

const FONT: { name: string } = { name: 'Vazirmatn' }
const FONT_FALLBACK: { name: string } = { name: 'Vazirmatn' }

/** Build the standardized WORKBOOK OBJECT (callers may append more sheets —
 *  e.g. payslip sheets — before writing). ExcelJS is used because the SheetJS
 *  community edition cannot write cell styles. */
export async function buildReportWorkbookObj(input: BuildWorkbookInput) {
  const ExcelJS = (await import('exceljs')).default
  const wb = new ExcelJS.Workbook()
  wb.creator = 'HozorPlus حضور+'
  wb.created = new Date()

  const ws = wb.addWorksheet(input.sheetName, {
    views: [{ rightToLeft: true, state: 'frozen', ySplit: 6 }],
  })
  // column definitions (keys + widths ONLY — headers are written manually at
  // row 6 below; passing `header` here would auto-create row 1 and shift the
  // whole layout)
  ws.columns = input.columns.map((c) => ({ key: c.key, width: c.width }))

  // ---- report header block (rows 1..5), merged full-width ----
  const nCols = input.columns.length
  const headerRows: Array<[string, string]> = [
    [input.orgName, 'FF0F766E'],
    [`گزارش ${input.reportTitle}`, 'FF134E4A'],
    [`تاریخ تولید: ${formatJalaliMarker(new Date(), { fa: true })}  —  ${new Date().toLocaleTimeString('fa-IR')}`, 'FF334155'],
    [`بازه: ${input.rangeLabel}  —  تعداد ردیف‌ها: ${input.rows.length.toLocaleString('fa-IR')}`, 'FF334155'],
    [`تهیه‌کننده: ${input.actingUser}`, 'FF334155'],
  ]
  for (const [text, fill] of headerRows) {
    const row = ws.addRow({ [input.columns[0].key]: text })
    ws.mergeCells(row.number, 1, row.number, nCols)
    const cell = row.getCell(1)
    cell.value = text
    cell.font = { ...FONT, bold: true, size: text === input.orgName ? 14 : 11, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } }
    cell.alignment = { horizontal: 'right', vertical: 'middle' }
    row.height = text === input.orgName ? 26 : 18
  }

  // ---- styled column header row (row 6) ----
  const headRow = ws.getRow(6)
  headRow.values = input.columns.map((c) => c.fa)
  for (let i = 1; i <= nCols; i++) {
    const cell = headRow.getCell(i)
    cell.font = { ...FONT, bold: true, size: 11, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
    cell.border = { bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } }
  }
  headRow.height = 28

  // ---- body rows with status colors + Persian enums ----
  const { DAY_DISPLAY_FILL, DAY_DISPLAY_TEXT } = await import('@/lib/day-status')
  for (const r of input.rows) {
    const row = ws.addRow({})
    for (let i = 0; i < input.columns.length; i++) {
      const col = input.columns[i]
      const cell = row.getCell(i + 1)
      const v = r[col.key]
      cell.value = v === null || v === undefined ? '' : (typeof v === 'number' ? v : String(v))
      cell.font = { ...FONT_FALLBACK, size: 10 }
      cell.alignment = {
        horizontal: col.kind === 'number' || col.kind === 'time' ? 'center' : 'right',
        vertical: 'middle',
        wrapText: false,
      }
      // status coloring: the status column gets the state's exact UI tint
      const stKey = col.kind === 'status' ? input.statusOf(r) : null
      const override = input.cellFill?.(r, col.key) ?? null
      if (stKey || override) {
        const fill = override ?? (stKey && DAY_DISPLAY_FILL[stKey as keyof typeof DAY_DISPLAY_FILL]) ?? 'FFF1F5F9'
        const text = override ? null : stKey && DAY_DISPLAY_TEXT[stKey as keyof typeof DAY_DISPLAY_TEXT]
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } }
        if (text) cell.font = { ...FONT_FALLBACK, size: 10, color: { argb: text }, bold: true }
      }
    }
  }

  // ---- footer notes ----
  ws.addRow({})
  const foot = ws.addRow({ [input.columns[0].key]: 'توجه: رنگ سلول وضعیت‌ها مطابق رابط کاربری نرم‌افزار است — راهنمای کامل رنگ‌ها در شیت «راهنمای رنگ وضعیت‌ها».' })
  ws.mergeCells(foot.number, 1, foot.number, nCols)
  const fcell = foot.getCell(1)
  fcell.font = { ...FONT_FALLBACK, size: 9, italic: true, color: { argb: 'FF64748B' } }
  fcell.alignment = { horizontal: 'right', vertical: 'middle' }
  for (const note of input.notes ?? []) {
    const nr = ws.addRow({ [input.columns[0].key]: note })
    ws.mergeCells(nr.number, 1, nr.number, nCols)
    const nc = nr.getCell(1)
    nc.font = { ...FONT_FALLBACK, size: 9, color: { argb: 'FF64748B' } }
    nc.alignment = { horizontal: 'right', vertical: 'middle' }
  }

  // ---- summary sheet (totals) ----
  if (input.summaryRows?.length) {
    const ss = wb.addWorksheet('خلاصه', { views: [{ rightToLeft: true }] })
    ss.columns = [{ header: 'شرح', key: 'label', width: 40 }, { header: 'مقدار', key: 'value', width: 30 }]
    const sh = ss.getRow(1)
    sh.values = ['شرح', 'مقدار']
    for (let i = 1; i <= 2; i++) {
      const c = sh.getCell(i)
      c.font = { ...FONT, bold: true, color: { argb: 'FFFFFFFF' } }
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }
      c.alignment = { horizontal: 'center' }
    }
    for (const s of input.summaryRows) {
      const r = ss.addRow({ label: s.label, value: s.value })
      r.getCell(1).font = { ...FONT_FALLBACK, size: 11 }
      r.getCell(2).font = { ...FONT_FALLBACK, size: 11 }
      r.getCell(1).alignment = { horizontal: 'right' }
      r.getCell(2).alignment = { horizontal: 'center' }
    }
  }

  // ---- legend sheet: every state + its color (self-describing file) ----
  const ls = wb.addWorksheet('راهنمای رنگ وضعیت‌ها', { views: [{ rightToLeft: true }] })
  ls.columns = [{ header: 'وضعیت', key: 'fa', width: 28 }, { header: 'رنگ سلول در گزارش', key: 'swatch', width: 32 }]
  const lh = ls.getRow(1)
  lh.values = ['وضعیت', 'رنگ سلول در گزارش']
  for (let i = 1; i <= 2; i++) {
    const c = lh.getCell(i)
    c.font = { ...FONT, bold: true, color: { argb: 'FFFFFFFF' } }
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }
    c.alignment = { horizontal: 'center' }
  }
  const { statusLegendRows } = await import('@/lib/day-status')
  for (const s of statusLegendRows()) {
    const r = ls.addRow({ fa: s.fa, swatch: s.fa })
    r.getCell(1).font = { ...FONT_FALLBACK, size: 11 }
    r.getCell(1).alignment = { horizontal: 'right' }
    const sw = r.getCell(2)
    sw.font = { ...FONT_FALLBACK, size: 10, color: { argb: s.text } }
    sw.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: s.fill } }
    sw.alignment = { horizontal: 'center' }
  }

  return wb
}

/** Convenience wrapper: standardized workbook → response-ready Buffer. */
export async function buildReportWorkbook(input: BuildWorkbookInput): Promise<Buffer> {
  const wb = await buildReportWorkbookObj(input)
  const out = await wb.xlsx.writeBuffer()
  return Buffer.from(out)
}

/** Jalali range label for headers (۱۰-digit Persian date strings). */
export function jalaliRangeLabel(from: Date, to: Date): string {
  return `${formatJalaliMarker(from, { fa: true })} تا ${formatJalaliMarker(to, { fa: true })}`
}

/** Standard response headers for an xlsx download. */
export function xlsxResponse(buf: Buffer, filename: string): Response {
  const res = new Response(new Uint8Array(buf))
  res.headers.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.headers.set('Content-Disposition', `attachment; filename="${filename}"`)
  return res
}
