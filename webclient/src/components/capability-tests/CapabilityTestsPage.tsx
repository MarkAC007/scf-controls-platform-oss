// SPDX-License-Identifier: AGPL-3.0-only
/**
 * CapabilityTestsPage — the organisation's capability tests (PIG R11), on the board kit.
 *
 * An incident response exercise, a continuity test or another test of whether the organisation
 * can do what its controls say: when it was run, the scenario, the result and the outcome, and its
 * findings, each recorded as a deficiency. A test is corrected, never deleted. The journey counts
 * tests run recently, whatever their result.
 *
 * A list (WorkList), not a board: a test is a dated record of something that already happened,
 * and moving it from Failed to Passed would rewrite that record. Its findings are the part that
 * moves, so they are a small board inside the test. The list sorts (newest first by default) and
 * groups by quarter, result or type; there are no bulk actions, as there were none before.
 *
 * The type filter goes to the server; the result filter, the open-findings filter and search work
 * on the list loaded. The counts are the whole record's, and Passed, With findings, Failed and
 * Open findings are also filters. A click on a row opens the test in a DetailSheet
 * (`?test=<id>`, App owns the address), and ⤢ shows the same body as a full page (`&full=1`).
 */
import { useMemo, useRef, useState, type JSX } from 'react'
import { useCapabilityTests } from '../../hooks/useCapabilityTests'
import { useOrgMembersQuery } from '../../hooks/useDeficiencies'
import { useIsOrgEditor } from '../../hooks/useHasOrgRole'
import type { CapabilityTest, CapabilityTestFilters, CapabilityTestResult, CapabilityTestType, Deficiency } from '../../types'
import { formatAuditDate } from '../../utils/auditValue'
import DeficiencyCompleteModal from '../deficiencies/DeficiencyCompleteModal'
import FilterBar, { FilterSearch, FilterSelect, SortSelect } from '../kit/FilterBar'
import StatStrip from '../kit/StatStrip'
import StatusPill from '../kit/StatusPill'
import WorkList, { useWorkListFold, type WorkListColumn, type WorkListGroup } from '../kit/WorkList'
import AddFindingModal from './AddFindingModal'
import CapabilityTestDetail, { findingSummary } from './CapabilityTestDetail'
import CapabilityTestFormModal from './CapabilityTestFormModal'
import { RESULTS, RESULT_LABELS, RESULT_TONES, TEST_TYPES, TEST_TYPE_LABELS } from './capabilityTestText'

type SortKey = 'tested' | 'title' | 'type' | 'result' | 'findings'
type GroupBy = 'quarter' | 'result' | 'type'

const TYPE_OPTIONS: { value: CapabilityTestType | ''; label: string }[] = [
  { value: '', label: 'All types' },
  ...TEST_TYPES.map((t) => ({ value: t, label: TEST_TYPE_LABELS[t] })),
]
const RESULT_OPTIONS: { value: CapabilityTestResult | ''; label: string }[] = [
  { value: '', label: 'All results' },
  ...RESULTS.map((r) => ({ value: r, label: RESULT_LABELS[r] })),
]
const SORT_LABELS: Record<Exclude<SortKey, 'tested'>, string> = {
  title: 'Title',
  type: 'Type',
  result: 'Result',
  findings: 'Open findings',
}
const GROUP_OPTIONS: { value: GroupBy; label: string }[] = [
  { value: 'quarter', label: 'Quarter' },
  { value: 'result', label: 'Result' },
  { value: 'type', label: 'Type' },
]
const LIST_PAGE_SIZE = 50

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))
const countText = (n: number) => `${n} test${n === 1 ? '' : 's'}`

function matchesSearch(t: CapabilityTest, term: string): boolean {
  if (!term) return true
  return [t.title, t.scenario, t.outcome].some((field) => field.toLowerCase().includes(term))
}

const RESULT_RANK = Object.fromEntries(RESULTS.map((r, i) => [r, i])) as Record<string, number>
const TYPE_RANK = Object.fromEntries(TEST_TYPES.map((t, i) => [t, i])) as Record<string, number>

/** The default order, and every other's tie-break: the day it was run, newest first, then title. */
function byTested(a: CapabilityTest, b: CapabilityTest): number {
  if (a.tested_on !== b.tested_on) return a.tested_on < b.tested_on ? 1 : -1
  return a.title.localeCompare(b.title)
}

function compare(key: SortKey, a: CapabilityTest, b: CapabilityTest): number {
  switch (key) {
    case 'tested':
      // Ascending is the default order, newest first, as the select names it.
      return byTested(a, b)
    case 'title':
      return a.title.localeCompare(b.title)
    case 'type':
      return TYPE_RANK[a.test_type] - TYPE_RANK[b.test_type]
    case 'result':
      return RESULT_RANK[a.result] - RESULT_RANK[b.result]
    case 'findings':
      return b.open_finding_count - a.open_finding_count || b.finding_count - a.finding_count
  }
}

/** "2026 Q4", from the day the test was run (YYYY-MM-DD). */
function quarterOf(day: string): string {
  const [year, month] = day.split('-').map(Number)
  return `${year} Q${Math.floor((month - 1) / 3) + 1}`
}

/**
 * The name each row's title button gives its test. Titles need not be unique, and accessible
 * names must be: a shared title adds the day it was run, and a shared title and day adds its
 * place among them.
 */
export function testNames(tests: CapabilityTest[]): Map<string, string> {
  const count = (key: (t: CapabilityTest) => string) => {
    const n = new Map<string, number>()
    for (const t of tests) n.set(key(t), (n.get(key(t)) ?? 0) + 1)
    return n
  }
  const byTitle = count((t) => t.title)
  const byDay = count((t) => `${t.title}\u0000${t.tested_on}`)
  const seen = new Map<string, number>()
  const names = new Map<string, string>()
  for (const t of tests) {
    let name = t.title
    if ((byTitle.get(t.title) ?? 0) > 1) {
      const key = `${t.title}\u0000${t.tested_on}`
      const total = byDay.get(key) ?? 0
      const place = (seen.get(key) ?? 0) + 1
      seen.set(key, place)
      name += total > 1
        ? ` (tested ${formatAuditDate(t.tested_on)}, ${place} of ${total})`
        : ` (tested ${formatAuditDate(t.tested_on)})`
    }
    names.set(t.id, name)
  }
  return names
}

interface Props {
  organizationId: string
  /** `?test=`: the test open in the sheet (or on its own page, with `testFull`). */
  testItem?: string | null
  testFull?: boolean
  onTestItemChange?: (id: string | null) => void
  onTestFullChange?: (full: boolean) => void
  /** Opens one of a test's findings as the deficiency it is. */
  onOpenFinding?: (deficiencyId: string) => void
}

export default function CapabilityTestsPage({
  organizationId,
  testItem = null,
  testFull = false,
  onTestItemChange,
  onTestFullChange,
  onOpenFinding,
}: Props): JSX.Element {
  const canEdit = useIsOrgEditor(organizationId)
  const [testType, setTestType] = useState<CapabilityTestType | ''>('')
  const [result, setResult] = useState<CapabilityTestResult | ''>('')
  const [openOnly, setOpenOnly] = useState(false)
  const [search, setSearch] = useState('')
  const [sortKey, setSortKey] = useState<SortKey | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [groupBy, setGroupBy] = useState<GroupBy>('quarter')
  // Owned here, not by the sheet, so a refetch that fails or drops a test from the filter cannot
  // unmount a form someone is typing in.
  const [recording, setRecording] = useState(false)
  const [correcting, setCorrecting] = useState<CapabilityTest | null>(null)
  const [addingTo, setAddingTo] = useState<CapabilityTest | null>(null)
  const [completingFinding, setCompletingFinding] = useState<Deficiency | null>(null)

  const filters = useMemo<CapabilityTestFilters>(() => (testType ? { test_type: testType } : {}), [testType])
  // The whole record, for the counts and the open test; the same query as the list when no type is chosen.
  const all = useCapabilityTests(organizationId)
  const listed = useCapabilityTests(organizationId, filters)
  const members = useOrgMembersQuery(organizationId)
  const users = members.data

  const counts = useMemo(() => {
    const rows = all.data ?? []
    const by = (r: CapabilityTestResult) => rows.filter((t) => t.result === r).length
    return {
      total: rows.length,
      passed: by('passed'),
      withFindings: by('passed_with_findings'),
      failed: by('failed'),
      openFindings: rows.reduce((n, t) => n + t.open_finding_count, 0),
    }
  }, [all.data])

  const term = search.trim().toLowerCase()
  const visible = useMemo(() => {
    const rows = (listed.data ?? []).filter(
      (t) => (!result || t.result === result) && (!openOnly || t.open_finding_count > 0) && matchesSearch(t, term),
    )
    const key = sortKey ?? 'tested'
    const sign = sortKey && sortDir === 'desc' ? -1 : 1
    return [...rows].sort((a, b) => (sortKey ? sign * compare(key, a, b) : 0) || byTested(a, b))
  }, [listed.data, result, openOnly, term, sortKey, sortDir])
  const names = useMemo(() => testNames(visible), [visible])
  const filtered = !!(testType || result || openOnly || term)

  /* ── List ──────────────────────────────────────────────────────────────── */

  const groups = useMemo<WorkListGroup<CapabilityTest>[]>(() => {
    switch (groupBy) {
      case 'quarter': {
        const byQuarter = new Map<string, CapabilityTest[]>()
        for (const t of visible) {
          const q = quarterOf(t.tested_on)
          byQuarter.set(q, [...(byQuarter.get(q) ?? []), t])
        }
        // Newest quarter first, whatever the rows are sorted by inside each.
        return [...byQuarter.entries()]
          .sort(([a], [b]) => (a < b ? 1 : -1))
          .map(([q, rows]) => ({ key: `q-${q}`, label: q, rows }))
      }
      case 'result':
        return RESULTS.map((r) => ({ key: r, label: RESULT_LABELS[r], rows: visible.filter((t) => t.result === r) }))
      case 'type':
        return TEST_TYPES.map((ty) => ({ key: ty, label: TEST_TYPE_LABELS[ty], rows: visible.filter((t) => t.test_type === ty) }))
    }
  }, [groupBy, visible])
  const listResetKey = [organizationId, testType, result, openOnly, term, groupBy].join('|')
  const fold = useWorkListFold(groups, listResetKey)

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(key)
      setSortDir('asc')
    }
  }

  const columns: WorkListColumn<CapabilityTest, SortKey>[] = [
    {
      key: 'test', label: 'TEST', className: 'work-list-col-main', sortKey: 'title',
      cell: (t) => (
        <button
          type="button"
          className="tasks-row-title work-list-title-btn"
          onClick={() => onTestItemChange?.(t.id)}
          aria-label={names.get(t.id) ?? t.title}
          title={t.title}
        >
          <span className="tasks-row-title-text">{t.title}</span>
        </button>
      ),
    },
    {
      key: 'result', label: 'RESULT', className: 'work-list-col-status', sortKey: 'result',
      cell: (t) => <StatusPill tone={RESULT_TONES[t.result]} label={RESULT_LABELS[t.result]} />,
    },
    {
      key: 'type', label: 'TYPE', className: 'work-list-col-priority', sortKey: 'type',
      cell: (t) => <span className="capability-test-type">{TEST_TYPE_LABELS[t.test_type]}</span>,
    },
    {
      key: 'tested', label: 'TESTED', className: 'work-list-col-due', sortKey: 'tested',
      cell: (t) => <span>Tested {formatAuditDate(t.tested_on)}</span>,
    },
    {
      key: 'findings', label: 'FINDINGS', className: 'work-list-col-who', sortKey: 'findings',
      cell: (t) => (
        <span className={t.open_finding_count > 0 ? 'capability-test-open-findings' : undefined}>{findingSummary(t)}</span>
      ),
    },
  ]

  /* ── The open test ─────────────────────────────────────────────────────── */

  // Looked up in the unfiltered record, so a filter never closes it. A refresh that drops it keeps
  // the last version shown, as the Deficiencies page does.
  const lastOpen = useRef<CapabilityTest | undefined>(undefined)
  const found = testItem ? (all.data ?? []).find((t) => t.id === testItem) : undefined
  if (found) lastOpen.current = found
  const openTest = found ?? (lastOpen.current?.id === testItem ? lastOpen.current : undefined)
  // The pager steps through what is shown, in the order it is shown.
  const order = groups.filter((g) => fold.isOpen(g.key)).flatMap((g) => g.rows)
  const modalOpen = recording || correcting !== null || addingTo !== null || completingFinding !== null

  const detail = (variant: 'sheet' | 'page', id: string) => {
    const index = order.findIndex((t) => t.id === id)
    const step = (by: number) => {
      const next = order[index + by]
      return index >= 0 && next ? () => onTestItemChange?.(next.id) : undefined
    }
    return (
      <CapabilityTestDetail
        variant={variant}
        organizationId={organizationId}
        testId={id}
        test={openTest}
        loading={all.isLoading}
        users={users}
        canEdit={canEdit}
        position={{ index, total: order.length }}
        onPrev={step(-1)}
        onNext={step(1)}
        onClose={() => onTestItemChange?.(null)}
        onToggleFull={onTestFullChange ? () => onTestFullChange(variant === 'sheet') : undefined}
        onCorrect={setCorrecting}
        onAddFinding={setAddingTo}
        onCompleteFinding={setCompletingFinding}
        onOpenFinding={onOpenFinding ? (d) => onOpenFinding(d.id) : undefined}
        modalOpen={modalOpen}
        // Closing hands focus back to the row of the test last shown.
        returnFocusTo={() => document.querySelector<HTMLElement>(
          `[data-capability-test-id="${CSS.escape(id)}"] .work-list-title-btn`,
        )}
      />
    )
  }

  const modals = (
    <>
      {recording && <CapabilityTestFormModal organizationId={organizationId} onClose={() => setRecording(false)} />}
      {correcting && (
        <CapabilityTestFormModal
          key={correcting.id}
          organizationId={organizationId}
          test={correcting}
          onClose={() => setCorrecting(null)}
        />
      )}
      {addingTo && (
        <AddFindingModal key={addingTo.id} organizationId={organizationId} test={addingTo} onClose={() => setAddingTo(null)} />
      )}
      {completingFinding && (
        <DeficiencyCompleteModal
          key={completingFinding.id}
          organizationId={organizationId}
          deficiency={completingFinding}
          onClose={() => setCompletingFinding(null)}
        />
      )}
    </>
  )

  if (testItem && testFull) {
    return (
      <div className="tasks-page capability-tests-page">
        {detail('page', testItem)}
        {modals}
      </div>
    )
  }

  const statValue = (n: number) => (all.data ? n : undefined)
  const pickResult = (r: CapabilityTestResult) => setResult((cur) => (cur === r ? '' : r))
  const loadState = listed.isLoading ? (
    <p className="tasks-loading">Loading capability tests…</p>
  ) : !listed.data ? (
    <div role="alert" className="gov-error">Could not load the capability tests: {errorText(listed.error)}</div>
  ) : visible.length === 0 ? (
    <p className="deficiency-empty">
      {filtered
        ? 'No capability tests match these filters.'
        : 'No capability tests recorded. Record an incident response exercise, a continuity test or another test of what the controls say the organisation can do; each finding becomes a deficiency.'}
    </p>
  ) : undefined

  return (
    <div className="tasks-page tasks-ws capability-tests-page">
      <header className="tasks-ws-head">
        <div className="tasks-ws-titlebar">
          <h1 className="tasks-ws-title">Capability Tests</h1>
          {!canEdit && (
            <p className="tasks-readonly-note">Only an editor or admin can record a test, correct one or add a finding.</p>
          )}
          <div className="tasks-ws-titlebar-end">
            <FilterSearch value={search} onChange={setSearch} placeholder="Search tests — title, scenario, outcome…" />
            {canEdit && (
              <button type="button" className="tasks-new-btn" onClick={() => setRecording(true)}>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M6 1.5v9M1.5 6h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
                Record test
              </button>
            )}
          </div>
        </div>

        <FilterBar
          ariaLabel="Capability test filters"
          count={listed.isSuccess ? countText(visible.length) : null}
          end={(
            <>
              <FilterSelect id="capability-test-group" label="Group" value={groupBy} options={GROUP_OPTIONS} onChange={setGroupBy} allValue="__none__" />
              <SortSelect
                id="capability-test-sort"
                options={(Object.keys(SORT_LABELS) as Exclude<SortKey, 'tested'>[]).map((k) => ({ value: k, label: SORT_LABELS[k] }))}
                value={sortKey === 'tested' ? null : sortKey}
                dir={sortDir}
                defaultLabel="Tested, newest first"
                onChange={(key) => {
                  setSortKey(key)
                  setSortDir('asc')
                }}
                onToggleDir={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
              />
            </>
          )}
        >
          <FilterSelect id="capability-test-type" label="Type" value={testType} options={TYPE_OPTIONS} onChange={setTestType} allValue="" />
          <FilterSelect id="capability-test-result" label="Result" value={result} options={RESULT_OPTIONS} onChange={setResult} allValue="" />
          <label className="deficiency-overdue-toggle">
            <input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />
            With open findings only
          </label>
        </FilterBar>
      </header>

      <StatStrip
        ariaLabel="Capability test counts"
        stats={[
          { key: 'total', label: 'TESTS', value: statValue(counts.total), valueClassName: 'tasks-stat-total', testId: 'capability-stat-total' },
          { key: 'passed', label: 'PASSED', value: statValue(counts.passed), valueClassName: 'tasks-stat-completed', testId: 'capability-stat-passed', onSelect: () => pickResult('passed'), active: result === 'passed' },
          { key: 'with-findings', label: 'PASSED WITH FINDINGS', value: statValue(counts.withFindings), valueClassName: 'tasks-stat-in-progress', testId: 'capability-stat-with-findings', onSelect: () => pickResult('passed_with_findings'), active: result === 'passed_with_findings' },
          { key: 'failed', label: 'FAILED', value: statValue(counts.failed), valueClassName: 'tasks-stat-overdue', testId: 'capability-stat-failed', onSelect: () => pickResult('failed'), active: result === 'failed' },
          { key: 'open-findings', label: 'OPEN FINDINGS', value: statValue(counts.openFindings), valueClassName: 'tasks-stat-total', testId: 'capability-stat-open-findings', divider: true, onSelect: () => setOpenOnly((o) => !o), active: openOnly },
        ]}
      />

      <div className="deficiency-page-body">
        {members.isError && (
          <div role="alert" className="gov-error">
            Could not load the members, so people show as unknown: {errorText(members.error)}
          </div>
        )}
        {listed.isError && listed.data && (
          <div role="alert" className="gov-error">
            Could not refresh the capability tests: {errorText(listed.error)}. Showing the last list loaded.
          </div>
        )}
        <WorkList
          idPrefix="capability-tests"
          className="capability-test-list"
          columns={columns}
          groups={groups}
          fold={fold}
          sort={{ key: sortKey, dir: sortDir }}
          onSort={handleSort}
          placeholder={loadState}
          pageSize={LIST_PAGE_SIZE}
          resetKey={listResetKey}
          rowAttributes={(t) => ({ 'data-capability-test-id': t.id, 'data-testid': `capability-test-${t.id}` })}
        />
      </div>

      {testItem && detail('sheet', testItem)}
      {modals}
    </div>
  )
}
