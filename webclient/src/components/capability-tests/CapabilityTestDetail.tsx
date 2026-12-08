// SPDX-License-Identifier: AGPL-3.0-only
/**
 * CapabilityTestDetail — one capability test, shown whole (PIG R11): in the kit's DetailSheet over
 * the list (`?test=<id>`), or (`&full=1`) as a full-width page of the same parts. One component
 * for both, as DeficiencyDetail is, so the test's logic lives once.
 *
 *   - lead: its title and type;
 *   - aside: its properties (type, day run, result, who recorded it, findings) and its actions,
 *     "Correct record" and "Add finding", which open the page's forms;
 *   - main: the scenario and the outcome, then the findings.
 *
 * A test is a dated record of something that happened, so it has no status board of its own: it
 * is corrected, never moved. Its findings are deficiencies and do move, so they are drawn as a
 * small board in the Findings section, with the Deficiencies page's adapter and move hook: the
 * same columns, the same Move menu and drag, the retest note to complete, a confirmation to cancel
 * or reopen, and the server's refusal (restoring a cancelled finding of a test recorded as passed)
 * said on the card. A click on a finding opens it as a deficiency (`onOpenFinding`), where it is
 * edited in full.
 */
import { useMemo, type JSX, type ReactNode } from 'react'
import { useCapabilityTest } from '../../hooks/useCapabilityTests'
import { localIsoDate } from '../../hooks/useDeficiencies'
import type { CapabilityTest, Deficiency, UserSimple } from '../../types'
import { formatAuditDate, formatServerDay } from '../../utils/auditValue'
import { deficiencyBoardAdapter, deficiencyBoardErrors } from '../deficiencies/deficiencyBoard'
import { useDeficiencyMove } from '../deficiencies/deficiencyMove'
import { STATUSES } from '../deficiencies/deficiencyText'
import DetailSheet, { type DetailSheetProps } from '../kit/DetailSheet'
import StatusPill from '../kit/StatusPill'
import WorkBoard from '../kit/WorkBoard'
import { RESULT_LABELS, RESULT_TONES, TEST_TYPE_LABELS } from './capabilityTestText'

export interface CapabilityTestDetailProps {
  variant: 'sheet' | 'page'
  organizationId: string
  testId: string
  /** The test, from the page's unfiltered list; undefined while loading or when not found. */
  test: CapabilityTest | undefined
  loading: boolean
  users: UserSimple[] | undefined
  canEdit: boolean
  /** Where it sits in the list as shown; index -1 when filtered out. */
  position: { index: number; total: number } | null
  onPrev?: () => void
  onNext?: () => void
  onClose: () => void
  /** ⤢ on the sheet, "Side panel" on the page. */
  onToggleFull?: () => void
  /** The page's forms: a refetch cannot unmount one half typed. */
  onCorrect: (t: CapabilityTest) => void
  onAddFinding: (t: CapabilityTest) => void
  /** Opens the retest-note dialog, which the page owns. */
  onCompleteFinding: (d: Deficiency) => void
  /** Opens a finding as the deficiency it is. */
  onOpenFinding?: (d: Deficiency) => void
  /** A dialog is open over the sheet: the findings board leaves focus to it. */
  modalOpen: boolean
  returnFocusTo?: () => HTMLElement | null
}

const TITLE_ID = 'capability-test-detail-title'

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="deficiency-detail-prop">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

export function findingSummary(t: Pick<CapabilityTest, 'finding_count' | 'open_finding_count'>): string {
  if (t.finding_count === 0) return 'No findings'
  return `${t.finding_count} finding${t.finding_count === 1 ? '' : 's'}, ${t.open_finding_count} open`
}

/** Mid-sentence, and the recorder may never have been a member (an API key's user). */
function recorderName(t: CapabilityTest, users: UserSimple[] | undefined): string | null {
  if (!t.recorded_by_user_id) return null
  const member = users?.find((u) => u.id === t.recorded_by_user_id)
  if (member) return member.display_name || member.email
  return users ? 'a user outside this organisation' : 'someone'
}

/** The test's findings on a small deficiency board, moved under the Deficiencies page's rules. */
function Findings({
  organizationId,
  test,
  users,
  canEdit,
  onAddFinding,
  onCompleteFinding,
  onOpenFinding,
  modalOpen,
}: Pick<CapabilityTestDetailProps, 'organizationId' | 'users' | 'canEdit' | 'onAddFinding' | 'onCompleteFinding' | 'onOpenFinding' | 'modalOpen'> & {
  test: CapabilityTest
}): JSX.Element {
  const detail = useCapabilityTest(organizationId, test.id)
  const findings = useMemo(() => detail.data?.findings ?? [], [detail.data])
  // Not optimistic: a finding moves when the server agrees, and the test's counts with it.
  const moves = useDeficiencyMove(organizationId, findings, onCompleteFinding)
  const today = localIsoDate()
  const adapter = deficiencyBoardAdapter({
    columns: STATUSES,
    canEdit,
    users,
    today,
    move: moves.move,
    onOpen: onOpenFinding,
    cancelledFoldable: true,
    showSource: false,
  })
  const errors = useMemo(() => deficiencyBoardErrors(findings, moves.errorFor), [findings, moves])
  const count = detail.data ? ` (${findings.length})` : ''

  return (
    <section className="deficiency-detail-section capability-test-findings" aria-labelledby="capability-test-findings-heading">
      <div className="capability-test-findings-head">
        <h2 className="deficiency-detail-label" id="capability-test-findings-heading">Findings{count}</h2>
        {canEdit && (
          <button type="button" className="btn-secondary btn-small" onClick={() => onAddFinding(test)}>
            Add finding
          </button>
        )}
      </div>
      {detail.isError && (
        <div role="alert" className="gov-error">
          Could not load the findings: {errorText(detail.error)}
          {detail.data ? '. Showing the last loaded.' : ''}
        </div>
      )}
      {detail.isLoading ? (
        <p className="gov-muted">Loading the findings…</p>
      ) : detail.data && findings.length === 0 ? (
        <p className="gov-muted">No findings recorded.</p>
      ) : detail.data ? (
        <WorkBoard
          items={findings}
          adapter={adapter}
          savingIds={moves.busyIds}
          errors={errors}
          modalOpen={modalOpen}
          noun={['finding', 'findings']}
          className="deficiency-board capability-findings-board"
        />
      ) : null}
    </section>
  )
}

export default function CapabilityTestDetail({
  variant,
  organizationId,
  testId,
  test: t,
  loading,
  users,
  canEdit,
  position,
  onPrev,
  onNext,
  onClose,
  onToggleFull,
  onCorrect,
  onAddFinding,
  onCompleteFinding,
  onOpenFinding,
  modalOpen,
  returnFocusTo,
}: CapabilityTestDetailProps): JSX.Element {
  const inSheet = variant === 'sheet'
  const frame = (parts: Partial<DetailSheetProps>) => (
    <DetailSheet
      label="Capability test"
      onClose={onClose}
      position={position}
      onPrev={onPrev}
      onNext={onNext}
      onExpand={onToggleFull}
      className="capability-test-sheet"
      returnFocusTo={returnFocusTo}
      {...parts}
    />
  )
  const pageFrame = (body: ReactNode) => (
    <div className="deficiency-detail deficiency-detail--page capability-test-page-detail">
      <div className="deficiency-detail-topbar">
        <button type="button" className="deficiency-detail-back" onClick={onClose}>
          ‹ Capability tests
        </button>
        {t && <StatusPill tone={RESULT_TONES[t.result]} label={RESULT_LABELS[t.result]} />}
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

  if (!t) {
    const note = loading
      ? <p className="deficiency-detail-note">Loading capability test…</p>
      : <p className="deficiency-detail-note" role="alert">This capability test was not found. It may belong to another organisation.</p>
    return inSheet ? frame({ placeholder: note }) : pageFrame(note)
  }

  const recorder = recorderName(t, users)

  const lead = (
    <div className="deficiency-detail-lead">
      <h1 className="deficiency-detail-title" id={TITLE_ID}>{t.title}</h1>
      <div className="deficiency-detail-chips">
        <span className="deficiency-chip">{TEST_TYPE_LABELS[t.test_type]}</span>
      </div>
    </div>
  )

  const aside = (
    <div className="deficiency-detail-aside">
      <dl className="deficiency-detail-props">
        <Prop label="Type">{TEST_TYPE_LABELS[t.test_type]}</Prop>
        <Prop label="Tested on">{formatAuditDate(t.tested_on)}</Prop>
        <Prop label="Result">{RESULT_LABELS[t.result]}</Prop>
        <Prop label="Recorded">
          {formatServerDay(t.created_at)}
          {recorder ? ` by ${recorder}` : ''}
        </Prop>
        <Prop label="Findings">{findingSummary(t)}</Prop>
      </dl>
      {canEdit && (
        <div className="deficiency-detail-actions">
          <button type="button" className="btn-secondary btn-small" onClick={() => onCorrect(t)}>
            Correct record
          </button>
        </div>
      )}
    </div>
  )

  const main = (
    <div className="deficiency-detail-main">
      <section className="deficiency-detail-section">
        <h2 className="deficiency-detail-label">Scenario</h2>
        <p>{t.scenario}</p>
      </section>
      <section className="deficiency-detail-section">
        <h2 className="deficiency-detail-label">Outcome</h2>
        <p>{t.outcome}</p>
      </section>
      <Findings
        organizationId={organizationId}
        test={t}
        users={users}
        canEdit={canEdit}
        onAddFinding={onAddFinding}
        onCompleteFinding={onCompleteFinding}
        onOpenFinding={onOpenFinding}
        modalOpen={modalOpen}
      />
    </div>
  )

  if (inSheet) {
    return frame({
      titleId: TITLE_ID,
      status: { tone: RESULT_TONES[t.result], label: RESULT_LABELS[t.result] },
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
