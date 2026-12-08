// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The counts strip over a work list: a row of numbers with their labels. A count that is not known
 * yet (still loading, or a filter that cannot be answered) shows a dash, never a zero.
 *
 * A stat with `onSelect` is a button and can act as a filter (click Overdue to show the overdue
 * ones); `active` says that filter is on. Without it the stat is plain text, as on Tasks.
 */
import type { ReactNode } from 'react'

export interface Stat {
  key: string
  label: ReactNode
  /** undefined or null while the count is not known. */
  value: number | null | undefined
  /** Extra class on the number, for its colour (`tasks-stat-overdue`). */
  valueClassName?: string
  testId?: string
  /** A thin rule before this stat: it stands apart from the ones before (a subset, not a part of the sum). */
  divider?: boolean
  onSelect?: () => void
  active?: boolean
}

export interface StatStripProps {
  stats: Stat[]
  /** The strip's name for a screen reader ("Task counts for this list"). */
  ariaLabel: string
}

export default function StatStrip({ stats, ariaLabel }: StatStripProps) {
  return (
    <div className="tasks-stats-strip" role="group" aria-label={ariaLabel}>
      {stats.map(stat => {
        const value = stat.value === undefined || stat.value === null ? '—' : stat.value
        const body = (
          <>
            <span className={`tasks-stat-value${stat.valueClassName ? ` ${stat.valueClassName}` : ''}`}>{value}</span>
            <span className="tasks-stat-label">{stat.label}</span>
          </>
        )
        return [
          stat.divider ? <div key={`${stat.key}-divider`} className="tasks-stat-divider" aria-hidden="true" /> : null,
          stat.onSelect ? (
            <button
              key={stat.key}
              type="button"
              className={`tasks-stat-item tasks-stat-item--action${stat.active ? ' tasks-stat-item--active' : ''}`}
              data-testid={stat.testId}
              aria-pressed={!!stat.active}
              onClick={stat.onSelect}
            >
              {body}
            </button>
          ) : (
            <div key={stat.key} className="tasks-stat-item" data-testid={stat.testId}>
              {body}
            </div>
          ),
        ]
      })}
    </div>
  )
}
