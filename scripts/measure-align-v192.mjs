// v1.9.2 bug ③ — measure table column alignment on the live app.
// Run inside agent-browser via `agent-browser eval "$(cat measure-align-v192.mjs)"`.
// Measures, for every <table> on the page:
//   * per-column header cell rect vs first body-row cell rect (dx, dw)
//   * table container overflow (does the table exceed its card/section width?)
//   * header/body row widths
JSON.stringify((() => {
  const out = []
  const tables = document.querySelectorAll('table')
  tables.forEach((tbl, ti) => {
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
      cols.push({
        h: hr ? [Math.round(hr.x), Math.round(hr.width)] : null,
        b: br ? [Math.round(br.x), Math.round(br.width)] : null,
        dx: hr && br ? Math.round(br.x - hr.x) : null,
        dw: hr && br ? Math.round(br.width - hr.width) : null,
      })
    }
    const tblRect = tbl.getBoundingClientRect()
    // nearest card-ish ancestor
    let card = tbl.closest('.max-h-\\[65vh\\], [data-slot="table-container"]')?.parentElement
    const container = tbl.parentElement
    const contRect = container.getBoundingClientRect()
    out.push({
      table: ti,
      headCells: headRow.cells.length,
      bodyCells: bodyRow.cells.length,
      cols,
      tableWidth: Math.round(tblRect.width),
      containerWidth: Math.round(contRect.width),
      tableExceedsContainer: Math.round(tblRect.right - contRect.right),
      scrollWidthVsClient: [container.scrollWidth, container.clientWidth],
    })
  })
  return out
})())
