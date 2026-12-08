// SPDX-License-Identifier: AGPL-3.0-only
/**
 * DeficiencyDetail — one deficiency, shown whole: in the kit's DetailSheet over the board or list
 * (`?deficiency=<id>`), or (`&full=1`) as a full-width page of the same parts.
 *
 * One component for both, as TaskDetailPage has, so the deficiency's logic lives once:
 *   - lead: its title, priority and overdue chips, and what it is raised against;
 *   - aside: its properties and the moves (Complete, Cancel, Reopen), through the page's move
 *     hook, so every path asks the same questions and the retest note is always required;
 *   - main: the edit form laid in place for an editor (the raise dialog is unchanged), the text
 *     read-only for a viewer, the retest note, and Activity (history and comments).
 */
import { useMemo, type JSX, type ReactNode } from 'react'
import { isOpenDeficiency, isOverdue, localIsoDate } from '../../hooks/useDeficiencies'
import type { ActionItemStatus, Deficiency, UserSimple } from '../../types'
import { formatAuditDate } from '../../utils/auditValue'
import AppLink from '../AppLink'
import ActivityFeed, { useEntityHistory } from '../kit/ActivityFeed'
import DetailSheet, { type DetailSheetProps } from '../kit/DetailSheet'
import StatusPill from '../kit/StatusPill'
import type { StatusTone } from '../kit/statusTone'
import DeficiencyFormModal from './DeficiencyFormModal'
import { deficiencyHistory } from './deficiencyHistory'
import { PRIORITY_LABELS, STATUS_LABELS, ownerLabel, sourceLabel } from './deficiencyText'

/** A deficiency's status as the kit's tones: the board's columns and the sheet's pill. */
export const DEFICIENCY_TONES: Record<ActionItemStatus, StatusTone> = {
  open: 'open',
  in_progress: 'progress',
  completed: 'done',
  cancelled: 'closed',
}

/** Its short id, or nothing for one the server has not numbered. Never the database id. */
export const deficiencyRef = (d: Pick<Deficiency, 'display_id'>): string | null => d.display_id || null

export interface DeficiencyDetailProps {
  variant: 'sheet' | 'page'
  organizationId: string
  deficiencyId: string
  /** The deficiency, from the page's unfiltered list; undefined while loading or when not found. */
  deficiency: Deficiency | undefined
  loading: boolean
  users: UserSimple[] | undefined
  canEdit: boolean
  /** Where it sits in the board or list as shown; index -1 when filtered out. */
  position: { index: number; total: number } | null
  onPrev?: () => void
  onNext?: () => void
  onClose: () => void
  /** ⤢ on the sheet, "Side panel" on the page. */
  onToggleFull?: () => void
  move: (d: Deficiency, target: ActionItemStatus) => Promise<boolean>
  isBusy: (d: Pick<Deficiency, 'id'>) => boolean
  errorFor: (d: Deficiency) => string | null
  /** Opens the retest-note dialog, which the page owns. */
  onComplete: (d: Deficiency) => void
  returnFocusTo?: () => HTMLElement | null
}

const TITLE_ID = 'deficiency-detail-title'

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="deficiency-detail-prop">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

export default function DeficiencyDetail({
  variant,
  organizationId,
  deficiencyId,
  deficiency: d,
  loading,
  users,
  canEdit,
  position,
  onPrev,
  onNext,
  onClose,
  onToggleFull,
  move,
  isBusy,
  errorFor,
  onComplete,
  returnFocusTo,
}: DeficiencyDetailProps): JSX.Element {
  const history = useEntityHistory(organizationId, 'deficiency', deficiencyId)
  const userName = useMemo(() => {
    const byId = new Map((users ?? []).map((u) => [u.id, u.display_name || u.email]))
    return (id: string) => byId.get(id)
  }, [users])
  const events = useMemo(() => deficiencyHistory(history.entries, userName), [history.entries, userName])

  const inSheet = variant === 'sheet'
  const frame = (parts: Partial<DetailSheetProps>) => (
    <DetailSheet
      label="Deficiency"
      onClose={onClose}
      position={position}
      onPrev={onPrev}
      onNext={onNext}
      onExpand={onToggleFull}
      className="deficiency-detail deficiency-detail--sheet"
      returnFocusTo={returnFocusTo}
      {...parts}
    />
  )
  const pageFrame = (body: ReactNode) => (
    <div className="deficiency-detail deficiency-detail--page">
      <div className="deficiency-detail-topbar">
        <button type="button" className="deficiency-detail-back" onClick={onClose}>
          ‹ Deficiencies
        </button>
        {d && deficiencyRef(d) && <span className="detail-sheet-id">{deficiencyRef(d)}</span>}
        {d && <StatusPill tone={DEFICIENCY_TONES[d.status]} label={STATUS_LABELS[d.status]} />}
        <div className="deficiency-detail-topbar-end">
          {position && (
            <span className="detail-sheet-position">
              {position.index >= 0 ? position.index + 1 : '—'} of {position.total} in view
            </span>
          )}
          <button type="button" className="detail-sheet-btn" aria-label="Previous" onClick={onPrev} disabled={!onPrev}>‹</button>
          <button type="button" className="detail-sheet-btn" aria-label="Next" onClick={onNext} disabled={!onNext}>›</button>
          {onToggleFull && (
            <button type="button" className="btn-secondary btn-small" onClick={onToggleFull}>
              Side panel
            </button>
          )}
        </div>
      </div>
      {body}
    </div>
  )

  if (!d) {
    const note = loading
      ? <p className="deficiency-detail-note">Loading deficiency…</p>
      : <p className="deficiency-detail-note" role="alert">This deficiency was not found. It may have been removed, or belong to another organisation.</p>
    return inSheet ? frame({ placeholder: note }) : pageFrame(note)
  }

  const open = isOpenDeficiency(d)
  const overdue = isOverdue(d, localIsoDate())
  const busy = isBusy(d)
  const error = errorFor(d)

  const lead = (
    <div className="deficiency-detail-lead">
      <h1 className="deficiency-detail-title" id={TITLE_ID}>{d.title}</h1>
      <div className="deficiency-detail-chips">
        <span className={`deficiency-chip deficiency-chip--${d.priority}`}>{PRIORITY_LABELS[d.priority]}</span>
        {overdue && <span className="deficiency-chip deficiency-chip--overdue">Overdue</span>}
      </div>
    </div>
  )

  const actions = canEdit && (
    <div className="deficiency-detail-actions">
      {open ? (
        <>
          <button type="button" className="btn-primary btn-small" onClick={() => onComplete(d)} disabled={busy}>
            Complete
          </button>
          <button type="button" className="btn-danger btn-small" onClick={() => void move(d, 'cancelled')} disabled={busy}>
            Cancel deficiency
          </button>
        </>
      ) : (
        <button type="button" className="btn-secondary btn-small" onClick={() => void move(d, 'open')} disabled={busy}>
          Reopen
        </button>
      )}
    </div>
  )

  const aside = (
    <div className="deficiency-detail-aside">
      <dl className="deficiency-detail-props">
        <Prop label="Status">{STATUS_LABELS[d.status]}</Prop>
        <Prop label="Priority">{PRIORITY_LABELS[d.priority]}</Prop>
        <Prop label="Owner">{ownerLabel(d, users)}</Prop>
        <Prop label="Due">{d.due_date ? formatAuditDate(d.due_date) : 'None'}</Prop>
        {d.scf_id && (
          <Prop label="Control">
            <AppLink to={{ kind: 'control', id: d.scf_id }} className="deficiency-subject-id">{d.scf_id}</AppLink>
          </Prop>
        )}
        {d.risk_code && (
          <Prop label="Risk">
            <AppLink to={{ kind: 'risk', id: d.risk_code }} className="deficiency-subject-id">{d.risk_code}</AppLink>
          </Prop>
        )}
        <Prop label="Source">
          {d.capability_test_id ? (
            <AppLink to={{ kind: 'capability-test', id: d.capability_test_id }}>{sourceLabel(d)}</AppLink>
          ) : (
            sourceLabel(d)
          )}
        </Prop>
        {d.completed_date && <Prop label="Completed">{formatAuditDate(d.completed_date)}</Prop>}
      </dl>
      {actions}
      {error && <div role="alert" className="gov-error">{error}</div>}
    </div>
  )

  const main = (
    <div className="deficiency-detail-main">
      {canEdit ? (
        <section className="deficiency-detail-section" aria-label="Details">
          {/* Keyed on the saved version, so a change made elsewhere (a move, a completion) starts it again */}
          <DeficiencyFormModal
            key={`${d.id}:${d.updated_at}`}
            variant="inline"
            organizationId={organizationId}
            deficiency={d}
            onClose={() => history.refresh()}
          />
        </section>
      ) : (
        <>
          <section className="deficiency-detail-section">
            <h2 className="deficiency-detail-label">Description</h2>
            <p>{d.description || 'None given.'}</p>
          </section>
          <section className="deficiency-detail-section">
            <h2 className="deficiency-detail-label">Root cause</h2>
            <p>{d.root_cause || 'None given.'}</p>
          </section>
        </>
      )}
      {d.retest_note && (
        <section className="deficiency-detail-section">
          <h2 className="deficiency-detail-label">Retest note</h2>
          <p>{d.retest_note}</p>
        </section>
      )}
      <ActivityFeed
        organizationId={organizationId}
        entity="deficiency"
        entityId={d.id}
        events={events}
        historyFailed={history.failed}
      />
    </div>
  )

  if (inSheet) {
    return frame({
      titleId: TITLE_ID,
      recordId: deficiencyRef(d) ?? undefined,
      status: { tone: DEFICIENCY_TONES[d.status], label: STATUS_LABELS[d.status] },
      lead,
      aside,
      main,
    })
  }
  return pageFrame(
    <div className="detail-sheet-grid deficiency-detail-grid">
      <div className="detail-sheet-lead">{lead}</div>
      <div className="detail-sheet-aside">{aside}</div>
      <div className="detail-sheet-main">{main}</div>
    </div>,
  )
}
