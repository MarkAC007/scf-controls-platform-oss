// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The bar over a work list while rows are selected: how many, the screen's own actions, and
 * "Clear selection". The actions are the caller's (Tasks: set a status, won't do); the bar is the
 * same everywhere.
 */
import type { ReactNode } from 'react'

export interface BulkBarProps {
  count: number
  busy: boolean
  /** The region's name ("Change the selected tasks"). */
  label: string
  onClear: () => void
  /** The actions, placed before "Clear selection". */
  children: ReactNode
}

export default function BulkBar({ count, busy, label, onClear, children }: BulkBarProps) {
  return (
    <div className="work-list-bulk-bar" role="region" aria-label={label}>
      <span className="work-list-bulk-count" aria-live="polite">
        {count} selected
      </span>
      <div className="work-list-bulk-actions">
        {children}
        <button type="button" className="work-list-bulk-btn work-list-bulk-btn--quiet" onClick={onClear} disabled={busy}>
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M3.5 3.5l7 7M10.5 3.5l-7 7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
          <span className="work-list-bulk-clear-text">Clear selection</span>
        </button>
      </div>
      {busy && <span className="work-list-bulk-busy">Saving…</span>}
    </div>
  )
}
