// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The list view of a work screen: a header row of sortable columns over groups of rows. Each group
 * shows a page of rows and offers the rest ("Show 25 more", "Show all"); a collapsible group (Tasks:
 * Closed) folds away unless it is all there is. Rows can be selected one by one or a group's shown
 * rows at once, and a bulk bar sits over the list while anything is selected. A click anywhere on a
 * row opens it, except on a control of its own or while text is being selected.
 *
 * The caller supplies the columns (header, class and cell), the groups (its own group function:
 * urgency, a field, or one group), the bulk actions and the selection. The rows are a list, not a
 * grid: sort state lives on the header buttons, not on aria-sort.
 */
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { pageOf } from '../../data/taskViews'

export type SortDir = 'asc' | 'desc'

export interface WorkListColumn<T, K extends string = string> {
  key: string
  /** The header text. */
  label: string
  /** The cell's class, on the header and on every row (`tasks-col-status`). */
  className: string
  /** Set for a column whose header sorts. */
  sortKey?: K
  cell: (item: T) => ReactNode
}

export interface WorkListGroup<T> {
  key: string
  label: string
  rows: T[]
  /** Folded away unless every group with rows is collapsible. */
  collapsible?: boolean
}

export interface WorkListSelection<T> {
  selected: ReadonlySet<string>
  canSelect: (item: T) => boolean
  /** The row box's name: "Select <title>". */
  labelOf: (item: T) => string
  onChange: (ids: string[], on: boolean) => void
  /** While a bulk change runs. */
  disabled?: boolean
}

/** Which collapsible groups are open. Owned by the screen, so its count can say how many rows are folded away. */
export interface WorkListFold {
  isOpen: (groupKey: string) => boolean
  setOpen: (groupKey: string, open: boolean) => void
  /** Rows in folded groups, or 0 when the folded groups are all there is. */
  hiddenCount: number
}

/** The fold state for a list's groups. A new `resetKey` (a filter, a search) folds them again. */
export function useWorkListFold<T>(groups: WorkListGroup<T>[], resetKey: string): WorkListFold {
  const [open, setOpenState] = useState<Record<string, boolean>>({})
  useEffect(() => {
    setOpenState({})
  }, [resetKey])
  return useMemo(() => {
    const onlyFolding = groups.length > 0 && groups.every(g => g.collapsible || g.rows.length === 0)
    const isOpen = (key: string) => {
      const group = groups.find(g => g.key === key)
      if (!group?.collapsible) return true
      return open[key] ?? onlyFolding
    }
    const hiddenCount = onlyFolding
      ? 0
      : groups.filter(g => g.collapsible && !isOpen(g.key)).reduce((sum, g) => sum + g.rows.length, 0)
    return {
      isOpen,
      setOpen: (key: string, value: boolean) => setOpenState(prev => ({ ...prev, [key]: value })),
      hiddenCount,
    }
  }, [groups, open])
}

export interface WorkListProps<T extends { id: string }, K extends string = string> {
  /** Prefix for the group heading ids (`tasks` gives `tasks-group-overdue`). */
  idPrefix: string
  columns: WorkListColumn<T, K>[]
  groups: WorkListGroup<T>[]
  fold: WorkListFold
  sort: { key: K | null; dir: SortDir }
  onSort: (key: K) => void
  /** Absent: no boxes at all (a viewer). */
  selection?: WorkListSelection<T>
  /** Shown over the list while anything is selected. */
  bulkBar?: ReactNode
  /** Shown over the list when set: what a bulk change could not do. */
  notice?: ReactNode
  /** Stands in for the groups while there are none to show (loading, empty). */
  placeholder?: ReactNode
  pageSize: number
  /** A row shown even past its group's page (one just made). */
  keepId?: string | null
  /** A new value starts every group again from its first page. */
  resetKey: string
  /** Extra classes on a row (`work-list-row--overdue`). */
  rowClassName?: (item: T) => string
  /** data-* attributes on a row. */
  rowAttributes?: (item: T) => Record<string, string>
  /** Under the row's cells: an error said in the row it happened in. */
  rowFooter?: (item: T) => ReactNode
  /** Extra class on the frame, for a screen's own column rules (`tasks-list`). */
  className?: string
}

/** The row's last cell: says the row opens, for the eye only (the title is the way in for a keyboard). */
const OPEN_CHEVRON = (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

/** Opens a row from anywhere on it by clicking its title control, except from a control of its own or while text is being selected. */
function openRowFromClick(event: MouseEvent<HTMLElement>) {
  const target = event.target as HTMLElement
  if (target.closest('button, a, input, select, textarea, label')) return
  if (window.getSelection()?.toString()) return
  event.currentTarget.querySelector<HTMLElement>('.work-list-title-btn')?.click()
}

export default function WorkList<T extends { id: string }, K extends string = string>({
  idPrefix,
  columns,
  groups,
  fold,
  sort,
  onSort,
  selection,
  bulkBar,
  notice,
  placeholder,
  pageSize,
  keepId = null,
  resetKey,
  rowClassName,
  rowAttributes,
  rowFooter,
  className,
}: WorkListProps<T, K>) {
  const [limits, setLimits] = useState<Record<string, number>>({})
  useEffect(() => {
    setLimits({})
  }, [resetKey])

  const header = (column: WorkListColumn<T, K>) => {
    if (!column.sortKey) return <div key={column.key} className={column.className}>{column.label}</div>
    const key = column.sortKey
    const active = sort.key === key
    return (
      <div
        key={column.key}
        className={`${column.className} work-list-sortable${active ? ' work-list-sorted' : ''}`}
        data-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      >
        <button
          type="button"
          className="work-list-sort-btn"
          onClick={() => onSort(key)}
          aria-pressed={active}
          aria-label={`Sort by ${column.label.toLowerCase()}${active ? `, ${sort.dir === 'asc' ? 'ascending' : 'descending'}` : ''}`}
        >
          {column.label}
          <span className="work-list-sort-indicator" aria-hidden="true">
            {active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}
          </span>
        </button>
      </div>
    )
  }

  const row = (item: T) => {
    const selectable = !!selection && selection.canSelect(item)
    const isSelected = !!selection && selection.selected.has(item.id)
    const extra = rowClassName?.(item)
    return (
      <div
        key={item.id}
        className={`work-list-row${extra ? ` ${extra}` : ''}${isSelected ? ' work-list-row--selected' : ''}`}
        role="listitem"
        {...rowAttributes?.(item)}
      >
        <div className="work-list-row-main" onClick={openRowFromClick}>
          <div className="work-list-select">
            {/* The whole cell is the box's target, so a near miss selects rather than opens */}
            {selectable && (
              <label className="work-list-check-hit">
                <input
                  type="checkbox"
                  className="work-list-check"
                  checked={isSelected}
                  onChange={e => selection.onChange([item.id], e.target.checked)}
                  aria-label={selection.labelOf(item)}
                  disabled={selection.disabled}
                />
              </label>
            )}
          </div>
          {columns.map(column => (
            <div key={column.key} className={column.className}>{column.cell(item)}</div>
          ))}
          <div className="work-list-open" aria-hidden="true">{OPEN_CHEVRON}</div>
        </div>
        {rowFooter?.(item)}
      </div>
    )
  }

  const section = (group: WorkListGroup<T>) => {
    const { key, label, rows, collapsible } = group
    if (rows.length === 0) return null
    const open = fold.isOpen(key)
    const limit = limits[key] ?? pageSize
    const page = pageOf(rows, limit, r => r.id === keepId)
    const headingId = `${idPrefix}-group-${key}`
    const selectable = selection ? page.rows.filter(selection.canSelect) : []
    const chosen = selection ? selectable.filter(r => selection.selected.has(r.id)).length : 0
    return (
      <section key={key} className={`work-list-group work-list-group--${key}`} aria-labelledby={headingId} data-group={key}>
        <div className="work-list-group-head">
          <span className="work-list-group-check-cell">
            {selection && selectable.length > 0 && open && (
              <label className="work-list-check-hit">
                <input
                  type="checkbox"
                  className="work-list-check"
                  checked={chosen > 0 && chosen === selectable.length}
                  ref={el => { if (el) el.indeterminate = chosen > 0 && chosen < selectable.length }}
                  onChange={e => selection.onChange(selectable.map(r => r.id), e.target.checked)}
                  aria-label={`Select the ${selectable.length} shown in ${label}`}
                  disabled={selection.disabled}
                />
              </label>
            )}
          </span>
          <h2 className="work-list-group-title" id={headingId}>
            {collapsible ? (
              <button
                type="button"
                className="work-list-group-toggle"
                aria-expanded={open}
                onClick={() => fold.setOpen(key, !open)}
              >
                <svg className="work-list-group-toggle-icon" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M4 2.5L7.5 6 4 9.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {label}
              </button>
            ) : label}
          </h2>
          <span className="work-list-group-count">{rows.length}</span>
        </div>
        {open && (
          <>
            <div className="work-list-rows" role="list" aria-labelledby={headingId}>
              {page.rows.map(row)}
            </div>
            {page.hidden > 0 && (
              <div className="work-list-group-more">
                <span className="work-list-group-more-text">
                  Showing {page.rows.length} of {rows.length}
                </span>
                <button
                  type="button"
                  className="work-list-group-more-btn"
                  onClick={() => setLimits(prev => ({ ...prev, [key]: limit + pageSize }))}
                >
                  Show {Math.min(pageSize, page.hidden)} more
                </button>
                <button
                  type="button"
                  className="work-list-group-more-btn work-list-group-show-all"
                  onClick={() => setLimits(prev => ({ ...prev, [key]: Infinity }))}
                >
                  Show all {rows.length}
                </button>
              </div>
            )}
          </>
        )}
      </section>
    )
  }

  return (
    <>
      {selection && selection.selected.size > 0 && bulkBar}
      {notice}
      <div className={`work-list${selection ? ' work-list--selectable' : ''}${className ? ` ${className}` : ''}`}>
        <div className="work-list-head">
          <div className="work-list-select" aria-hidden="true" />
          {columns.map(header)}
          <div className="work-list-open" aria-hidden="true" />
        </div>
        <div className="work-list-body">
          {placeholder ?? groups.map(section)}
        </div>
      </div>
    </>
  )
}
