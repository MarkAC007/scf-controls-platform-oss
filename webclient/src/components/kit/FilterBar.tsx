// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The horizontal filter bar over a work list, and the pieces that go in it: whose items (a
 * two-way toggle), filter selects drawn as "Label: value ▾", the search box and the sort control.
 * The bar ends with the count ("203 tasks · 12 closed hidden") and whatever the screen puts last,
 * usually the sort.
 *
 * The pieces are separate so a screen can place them where it already has them: Tasks keeps its
 * search box in the title bar.
 */
import type { ReactNode } from 'react'

/** The chevron drawn inside a select whose browser arrow is hidden. */
const SELECT_ARROW = (
  <svg className="tasks-filter-arrow" width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

export interface FilterBarProps {
  /** The group's name for a screen reader ("Task filters"). */
  ariaLabel: string
  children: ReactNode
  /** "203 tasks"; null while the count is not known. */
  count?: string | null
  /** Said after the count, e.g. " · 12 closed hidden". */
  countNote?: string | null
  /** Placed last, after the count. */
  end?: ReactNode
}

export default function FilterBar({ ariaLabel, children, count, countNote, end }: FilterBarProps) {
  return (
    <div className="tasks-ws-filters" role="group" aria-label={ariaLabel}>
      {children}
      <div className="tasks-ws-filters-end">
        {count && (
          <span className="tasks-ws-count">
            {count}
            {countNote && <span className="tasks-ws-count-note">{countNote}</span>}
          </span>
        )}
        {end}
      </div>
    </div>
  )
}

export interface FilterOption<V extends string = string> {
  value: V
  label: string
}

export interface FilterSelectProps<V extends string> {
  id: string
  label: string
  value: V
  options: FilterOption<V>[]
  onChange: (value: V) => void
  /** The value meaning "no filter"; any other value marks the filter active. */
  allValue?: string
  ariaLabel?: string
  describedBy?: string
}

/** A filter drawn as "Label: value ▾", marked when it is narrowing the list. */
export function FilterSelect<V extends string>({
  id, label, value, options, onChange, allValue = 'all', ariaLabel, describedBy,
}: FilterSelectProps<V>) {
  return (
    <div className={`tasks-filter${value !== allValue ? ' tasks-filter--active' : ''}`}>
      <label className="tasks-filter-label" htmlFor={id}>{label}</label>
      <select
        id={id}
        className="tasks-filter-select"
        value={value}
        onChange={e => onChange(e.target.value as V)}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
      >
        {options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      </select>
      {SELECT_ARROW}
    </div>
  )
}

export interface ScopeToggleProps<V extends string> {
  /** The group's name ("Whose tasks"). */
  label: string
  value: V
  options: FilterOption<V>[]
  onChange: (value: V) => void
}

/** Whose items: "My Tasks" or "All Tasks", one pressed. */
export function ScopeToggle<V extends string>({ label, value, options, onChange }: ScopeToggleProps<V>) {
  return (
    <div className="task-view-toggle" role="group" aria-label={label}>
      {options.map(opt => (
        <button
          key={opt.value}
          onClick={() => onChange(opt.value)}
          className={`task-view-btn${value === opt.value ? ' task-view-btn--active' : ''}`}
          type="button"
          aria-pressed={value === opt.value}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

export interface FilterSearchProps {
  value: string
  onChange: (value: string) => void
  placeholder: string
}

/** The search box. Its placeholder is also its name, so the two cannot drift apart. */
export function FilterSearch({ value, onChange, placeholder }: FilterSearchProps) {
  return (
    <div className="tasks-search">
      <svg className="tasks-search-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <input
        type="search"
        className="tasks-search-input"
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
      />
    </div>
  )
}

export type SortDir = 'asc' | 'desc'

export interface SortSelectProps<K extends string> {
  id: string
  options: FilterOption<K>[]
  /** null is the screen's own order, named by `defaultLabel`. */
  value: K | null
  dir: SortDir
  defaultLabel: string
  onChange: (key: K | null) => void
  onToggleDir: () => void
}

/**
 * The sort as a control that is there at every width: the column headers cover what has a
 * column, and on a narrow screen there are no headers at all. The direction button shows only
 * once a key is chosen.
 */
export function SortSelect<K extends string>({
  id, options, value, dir, defaultLabel, onChange, onToggleDir,
}: SortSelectProps<K>) {
  return (
    <div className="tasks-sort">
      <label className="tasks-sort-label" htmlFor={id}>Sort</label>
      <div className="tasks-sort-field">
        <select
          id={id}
          className="tasks-sort-select"
          value={value ?? ''}
          onChange={e => onChange(options.find(o => o.value === e.target.value)?.value ?? null)}
        >
          <option value="">{defaultLabel}</option>
          {options.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        {value && (
          <button
            type="button"
            className="tasks-sort-dir"
            onClick={onToggleDir}
            aria-label={`${dir === 'asc' ? 'Ascending' : 'Descending'} order. Switch to ${dir === 'asc' ? 'descending' : 'ascending'}.`}
            title={dir === 'asc' ? 'Ascending' : 'Descending'}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path
                d={dir === 'asc' ? 'M7 11V3M3.5 6.5L7 3l3.5 3.5' : 'M7 3v8M3.5 7.5L7 11l3.5-3.5'}
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </div>
    </div>
  )
}
