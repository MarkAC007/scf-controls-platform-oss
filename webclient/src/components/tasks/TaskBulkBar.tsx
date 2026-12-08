// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What can be done to the selected tasks at once: give them a status, or close them as won't do
 * with one reason. Shown only while something is selected, and only to those who may change tasks.
 */
import { STATUS_LABELS } from '../../data/taskModel'
import BulkBar from '../kit/BulkBar'

const BULK_STATUSES = ['not_started', 'in_progress', 'completed'] as const

export interface TaskBulkBarProps {
  count: number
  busy: boolean
  onSetStatus: (status: string) => void
  onWontDo: () => void
  onClear: () => void
}

export default function TaskBulkBar({ count, busy, onSetStatus, onWontDo, onClear }: TaskBulkBarProps) {
  return (
    <BulkBar count={count} busy={busy} label="Change the selected tasks" onClear={onClear}>
      <label className="tasks-sr-only" htmlFor="tasks-bulk-status">Set status of the selected tasks</label>
      <span className="work-list-bulk-select-wrap">
        <select
          id="tasks-bulk-status"
          className="work-list-bulk-select"
          value=""
          disabled={busy}
          onChange={e => { if (e.target.value) onSetStatus(e.target.value) }}
        >
          <option value="">Set status…</option>
          {BULK_STATUSES.map(status => (
            <option key={status} value={status}>{STATUS_LABELS[status]}</option>
          ))}
        </select>
        <svg className="work-list-bulk-select-arrow" width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      <button type="button" className="work-list-bulk-btn" onClick={onWontDo} disabled={busy}>
        Won&rsquo;t do…
      </button>
    </BulkBar>
  )
}
