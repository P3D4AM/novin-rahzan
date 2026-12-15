'use client'

/**
 * v1.9.3 (§2) — shared smart-table sorting utilities.
 * =====================================================================
 * One hook + one header component for EVERY table in the app (client-side
 * datasets AND server-paginated ones — the hook exposes the sortBy/sortDir
 * params for the server case). The 3-state cycle: click 1 = ascending,
 * click 2 = descending, click 3 = back to the table's DEFAULT order.
 *
 * Comparison rules (task §2): strings compare with the Persian locale;
 * numbers/dates compare by VALUE (never by display text); empty/null values
 * ALWAYS sort to the END regardless of direction. Sorting never touches
 * filters, selections or the database.
 */

import { useMemo, useState } from 'react'
import { TableHead } from '@/components/ui/table'
import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react'
import { cn } from '@/lib/utils'

export type SortDir = 'asc' | 'desc'
/**
 * v1.10.1 (final-audit §8-item11): `touched` distinguishes the RESET state
 * (key=defaultKey, dir=defaultDir, untouched) from an EXPLICITLY chosen
 * (defaultKey, defaultDir) — the old machine could never tell them apart, so
 * clicking the default column from its reset state reset forever (a dead
 * button) and the documented 3-stage cycle never started for it.
 */
export interface SortState { key: string | null; dir: SortDir; touched?: boolean }

/** Normalize a cell value for comparison. Empty → always last. */
function cmpValue(a: unknown, b: unknown): number {
  const empty = (v: unknown) => v === null || v === undefined || v === ''
  const ea = empty(a)
  const eb = empty(b)
  if (ea && eb) return 0
  if (ea) return 1 // empties sink in BOTH directions
  if (eb) return -1
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime()
  if (typeof a === 'number' && typeof b === 'number') return a - b
  const sa = String(a)
  const sb = String(b)
  // numeric-looking strings compare numerically (amounts, codes)
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) return Number(sa) - Number(sb)
  return sa.localeCompare(sb, 'fa')
}

/** Client-side sorting hook: full dataset order, 3-state cycle, empties last. */
export function useTableSort<T>(
  items: T[],
  getters: Record<string, (row: T) => unknown>,
  defaultKey: string | null = null,
  defaultDir: SortDir = 'asc',
) {
  const [state, setState] = useState<SortState>({ key: defaultKey, dir: defaultDir })

  const sorted = useMemo(() => {
    if (!state.key || !getters[state.key]) return items
    const g = getters[state.key]
    const copy = [...items]
    copy.sort((a, b) => {
      const c = cmpValue(g(a), g(b))
      return state.dir === 'asc' ? c : -c
    })
    // empties last: re-run partition (cmpValue already sinks empties for asc;
    // the negation for desc would float them — fix explicitly)
    if (state.dir === 'desc') {
      const empty = (row: T) => {
        const v = g(row)
        return v === null || v === undefined || v === ''
      }
      copy.sort((a, b) => (empty(a) ? 1 : empty(b) ? -1 : 0))
    }
    return copy
  }, [items, state, getters])

  const onHeaderClick = (key: string) => {
    setState((prev) => {
      // v1.10.1 (final-audit §8-item11): from the RESET state the cycle ENTERS
      // at the opposite of the default direction; the 3rd explicit click on a
      // column resets to the untouched default order — for EVERY column,
      // including the default one (previously a dead button).
      const atReset = !prev.touched && prev.key === defaultKey && prev.dir === defaultDir
      if (atReset) return { key, dir: defaultDir === 'asc' ? 'desc' : 'asc', touched: true }
      if (prev.key !== key) return { key, dir: 'asc', touched: true }
      if (prev.dir === 'asc') return { key, dir: 'desc', touched: true }
      return { key: defaultKey, dir: defaultDir, touched: false } // reset
    })
  }

  return { sorted, sortState: state, onHeaderClick }
}

/** Server-side sorting state (for paginated APIs): same 3-state cycle. */
export function useServerSort(defaultKey: string, defaultDir: SortDir = 'desc') {
  const [state, setState] = useState<SortState>({ key: defaultKey, dir: defaultDir })
  const onHeaderClick = (key: string) => {
    setState((prev) => {
      // v1.10.1 (§8-item11): same touched-flag semantics as the client hook —
      // the reset state enters the cycle; an explicitly chosen sort resets.
      const atReset = !prev.touched && prev.key === defaultKey && prev.dir === defaultDir
      if (atReset) return { key, dir: defaultDir === 'asc' ? 'desc' : 'asc', touched: true }
      if (prev.key !== key) return { key, dir: 'asc', touched: true }
      if (prev.dir === 'asc') return { key, dir: 'desc', touched: true }
      return { key: defaultKey, dir: defaultDir, touched: false } // reset
    })
  }
  return { sortState: state, onHeaderClick }
}

/** A clickable sortable header cell with the direction indicator. */
export function SortableHead({
  label, sortKey, sortState, onHeaderClick, className, align = 'start',
}: {
  label: string
  sortKey: string
  sortState: SortState
  onHeaderClick: (key: string) => void
  className?: string
  align?: 'start' | 'center'
}) {
  const active = sortState.key === sortKey
  const Icon = !active ? ChevronsUpDown : sortState.dir === 'asc' ? ArrowUp : ArrowDown
  return (
    <TableHead
      className={cn('select-none', align === 'center' && 'text-center', className)}
    >
      <button
        type="button"
        onClick={() => onHeaderClick(sortKey)}
        className="inline-flex items-center gap-1 hover:text-foreground/80 transition-colors"
        title="مرتب‌سازی"
      >
        <span>{label}</span>
        <Icon className={cn('h-3.5 w-3.5', active ? 'text-primary' : 'text-muted-foreground/50')} />
      </button>
    </TableHead>
  )
}
