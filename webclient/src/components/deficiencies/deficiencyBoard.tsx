// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The deficiency board's adapter: its columns, its cards and its move rules, in one place for
 * every board that shows deficiencies. The Deficiencies page draws the whole record with it; a
 * capability test's sheet draws the test's findings with it (they are deficiencies), so a finding
 * moves under exactly the rules, dialogs and refusals it has on the Deficiencies page.
 *
 * Move rules (`canMove`): a viewer moves nothing, nor does a move to the column a card is in.
 * Completing needs a retest note and cancelling or reopening a confirmation, so those are
 * `dialog`; Open ↔ In progress is a plain move. The move itself is the caller's
 * (`useDeficiencyMove`), which asks those questions whichever way the move started.
 */
import type { ReactNode } from 'react'
import { isOpenDeficiency, isOverdue } from '../../hooks/useDeficiencies'
import type { ActionItemStatus, Deficiency, UserSimple } from '../../types'
import { formatAuditDate } from '../../utils/auditValue'
import AppLink from '../AppLink'
import type { BoardAdapter, MoveVerdict } from '../kit/WorkBoard'
import { DEFICIENCY_TONES, deficiencyRef } from './DeficiencyDetail'
import { PRIORITY_LABELS, STATUS_LABELS, ownerLabel, sourceLabel } from './deficiencyText'

export interface DeficiencyBoardOptions {
  /** The statuses drawn as columns, in workflow order. */
  columns: ActionItemStatus[]
  canEdit: boolean
  users: UserSimple[] | undefined
  /** The reader's today, YYYY-MM-DD, for the overdue mark. */
  today: string
  move: (d: Deficiency, target: ActionItemStatus) => Promise<boolean>
  onOpen?: (d: Deficiency) => void
  /** Cancelled folds into a rail ("No longer counted."). Only when it is not the only column. */
  cancelledFoldable: boolean
  /**
   * The card's source chip. Off where every card has the same source, a capability test's own
   * findings, which would only link back to the test they are shown in.
   */
  showSource?: boolean
}

/** May `d` go to `to`, and does it ask first? The same answer on every deficiency board. */
export function deficiencyCanMove(canEdit: boolean, d: Deficiency, to: string): MoveVerdict {
  if (!canEdit || to === d.status) return 'refused'
  if (to === 'completed' || to === 'cancelled' || !isOpenDeficiency(d)) return 'dialog'
  return 'ok'
}

export function deficiencyBoardAdapter({
  columns,
  canEdit,
  users,
  today,
  move,
  onOpen,
  cancelledFoldable,
  showSource = true,
}: DeficiencyBoardOptions): BoardAdapter<Deficiency> {
  const source = (d: Deficiency): ReactNode =>
    d.capability_test_id ? (
      <AppLink to={{ kind: 'capability-test', id: d.capability_test_id }} className="deficiency-card-source">
        {sourceLabel(d)}
      </AppLink>
    ) : (
      <span className="deficiency-card-source">{sourceLabel(d)}</span>
    )
  return {
    columns: columns.map((s) => ({
      key: s,
      label: STATUS_LABELS[s],
      tone: DEFICIENCY_TONES[s],
      ...(s === 'cancelled' && cancelledFoldable ? { collapsible: true, hint: 'No longer counted.' } : {}),
    })),
    statusOf: (d) => d.status,
    canMove: (d, to) => deficiencyCanMove(canEdit, d, to),
    move: (d, to) => move(d, to as ActionItemStatus),
    onOpen,
    card: (d) => ({
      title: d.title,
      id: deficiencyRef(d) ?? undefined,
      chip: showSource ? source(d) : undefined,
      priority: { label: PRIORITY_LABELS[d.priority], className: `deficiency-priority--${d.priority}` },
      overdue: isOverdue(d, today),
      meta: (
        <span className="deficiency-card-meta">
          {d.scf_id && (
            <AppLink to={{ kind: 'control', id: d.scf_id }} className="deficiency-subject-id">{d.scf_id}</AppLink>
          )}
          {d.risk_code && (
            <AppLink to={{ kind: 'risk', id: d.risk_code }} className="deficiency-subject-id">{d.risk_code}</AppLink>
          )}
        </span>
      ),
      footer: (
        <span className="deficiency-card-foot">
          <span>{ownerLabel(d, users)}</span>
          <span>
            {d.completed_date
              ? `Completed ${formatAuditDate(d.completed_date)}`
              : d.due_date ? `Due ${formatAuditDate(d.due_date)}` : 'No due date'}
          </span>
        </span>
      ),
    }),
  }
}

/** The refusals to say on the cards, by deficiency id. */
export function deficiencyBoardErrors(items: Deficiency[], errorFor: (d: Deficiency) => string | null): Record<string, string> {
  const out: Record<string, string> = {}
  for (const d of items) {
    const e = errorFor(d)
    if (e) out[d.id] = e
  }
  return out
}
