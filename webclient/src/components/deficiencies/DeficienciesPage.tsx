// SPDX-License-Identifier: AGPL-3.0-only
/**
 * DeficienciesPage — the organisation's plan of action and milestones (PIG R8), on the board kit.
 *
 * Every control deficiency, whoever or whatever raised it: by hand, a control going at risk,
 * insufficient evidence, a rejected file, or a capability test. The counts come from the whole
 * record (status and overdue) and the server's summary (open and material); the domain and risk
 * filters go to the server, everything else is applied in the browser so switching views or
 * statuses never waits on a fetch.
 *
 * Two views of one record: a Board (WorkBoard, a column per status in workflow order) and a List
 * (WorkList: sort, group, select, bulk change). The view is the viewer's: `?view=` wins, then the
 * one they last chose here, then the list. A click on a card or row opens the deficiency in a
 * DetailSheet (`?deficiency=<id>`), and ⤢ shows the same body as a full page (`&full=1`).
 *
 * Every move goes through one hook (deficiencyMove), whatever starts it: a drag, the Move menu,
 * the sheet's buttons or a bulk change. Completing always asks for the retest note; cancelling
 * and reopening always ask first. A plain move is drawn at once and put back if the server
 * refuses it.
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { updateDeficiency } from '../../data/apiClient'
import { readAppLocation, replaceSearch, withDeficiencyView } from '../../data/appUrl'
import { runBulk } from '../../data/taskViews'
import { useConfirm } from '../../contexts/ConfirmContext'
import { useIsOrgEditor } from '../../hooks/useHasOrgRole'
import {
  invalidateDeficiencies,
  isOpenDeficiency,
  isOverdue,
  localIsoDate,
  useDeficiencies,
  useDeficiencySummary,
  useOrgMembersQuery,
} from '../../hooks/useDeficiencies'
import type { ActionItemStatus, Deficiency, DeficiencyFilters } from '../../types'
import { formatAuditDate } from '../../utils/auditValue'
import AppLink from '../AppLink'
import BulkBar from '../kit/BulkBar'
import FilterBar, { FilterSearch, FilterSelect, SortSelect } from '../kit/FilterBar'
import StatStrip from '../kit/StatStrip'
import StatusPill from '../kit/StatusPill'
import WorkBoard from '../kit/WorkBoard'
import WorkList, { useWorkListFold, type WorkListColumn, type WorkListGroup } from '../kit/WorkList'
import WorkViewSwitch, { initialView, rememberedView, type WorkView } from '../kit/WorkViewSwitch'
import DeficiencyCompleteModal from './DeficiencyCompleteModal'
import { deficiencyBoardAdapter, deficiencyBoardErrors } from './deficiencyBoard'
import DeficiencyDetail, { DEFICIENCY_TONES, deficiencyRef } from './DeficiencyDetail'
import DeficiencyFormModal from './DeficiencyFormModal'
import { useDeficiencyMove } from './deficiencyMove'
import { PRIORITIES, PRIORITY_LABELS, STATUSES, STATUS_LABELS, ownerLabel, sourceLabel } from './deficiencyText'

type StatusFilter = 'all' | 'active' | ActionItemStatus
type SortKey = 'due' | 'priority' | 'id' | 'title' | 'status'
type GroupBy = 'status' | 'severity' | 'owner' | 'due'

const STATUS_OPTIONS: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Open or in progress' },
  { value: 'open', label: 'Open' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
]

const SORT_LABELS: Record<SortKey, string> = {
  due: 'Due date',
  priority: 'Priority',
  id: 'Deficiency id',
  title: 'Title',
  status: 'Status',
}

const GROUP_OPTIONS: { value: GroupBy; label: string }[] = [
  { value: 'status', label: 'Status' },
  { value: 'severity', label: 'Priority' },
  { value: 'owner', label: 'Owner' },
  { value: 'due', label: 'Due' },
]

const ACTIVE_STATUSES = STATUSES.filter((s) => isOpenDeficiency({ status: s }))
const LIST_PAGE_SIZE = 50
const BOARD_PAGE_SIZE = 25

/** The statuses a Status filter choice shows: the board's columns, the list's rows. */
function boardStatuses(status: StatusFilter): ActionItemStatus[] {
  if (status === 'all') return STATUSES
  if (status === 'active') return ACTIVE_STATUSES
  return [status]
}

/** Local storage: the view this viewer last chose here (the kit's key for this screen). */
export const DEFICIENCY_VIEW_STORAGE_KEY = 'scf.view.deficiencies'
/** Where the view was kept before the kit: still read, so nobody's choice is lost. */
const LEGACY_VIEW_STORAGE_KEY = 'scf.deficiencies.view'
/** Local storage: whether this viewer keeps the Cancelled column folded. */
export const BOARD_COLLAPSE_STORAGE_KEY = 'scf.deficiencies.board.cancelledCollapsed'

function legacyView(): WorkView | null {
  try {
    const v = window.localStorage.getItem(LEGACY_VIEW_STORAGE_KEY)
    return v === 'list' || v === 'board' ? v : null
  } catch {
    return null
  }
}

const rememberedOrDefault = (): WorkView => rememberedView('deficiencies') ?? legacyView() ?? 'list'

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(BOARD_COLLAPSE_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

function writeCollapsed(collapsed: boolean) {
  try {
    window.localStorage.setItem(BOARD_COLLAPSE_STORAGE_KEY, String(collapsed))
  } catch {
    // Private mode or storage full: the choice lasts this visit only.
  }
}

/**
 * Take the view from the address bar, and name it there when the address is this page's but says
 * no view (an in-app link, or Back to an entry made before views existed). Leaves any other page's
 * address alone.
 */
function syncViewFromUrl(setView: (v: WorkView) => void) {
  const loc = readAppLocation(window.location.search)
  if (loc.tab !== 'deficiencies') return
  const next = loc.deficiencyView ?? rememberedOrDefault()
  setView(next)
  if (!loc.deficiencyView) replaceSearch(withDeficiencyView(window.location.search, next))
}

const emptyText = (filtered: boolean) =>
  filtered
    ? 'No deficiencies match these filters.'
    : 'No deficiencies recorded. They are raised by hand here or on a control, and automatically when a control goes at risk, its evidence is insufficient or rejected, or a capability test finds a gap.'

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))
const countText = (n: number) => `${n} deficienc${n === 1 ? 'y' : 'ies'}`

function matchesSearch(d: Deficiency, term: string): boolean {
  if (!term) return true
  return [d.title, d.scf_id, d.risk_code, d.description, d.display_id]
    .some((field) => field?.toLowerCase().includes(term))
}

const PRIORITY_RANK = Object.fromEntries(PRIORITIES.map((p, i) => [p, i])) as Record<string, number>
const STATUS_RANK = Object.fromEntries(STATUSES.map((s, i) => [s, i])) as Record<string, number>

/** The default order, and the tie-break for every other: due date (none last), then priority, then id. */
function byDue(a: Deficiency, b: Deficiency): number {
  if (a.due_date !== b.due_date) {
    if (!a.due_date) return 1
    if (!b.due_date) return -1
    return a.due_date < b.due_date ? -1 : 1
  }
  return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || (a.deficiency_number ?? 0) - (b.deficiency_number ?? 0)
}

function compare(key: SortKey, a: Deficiency, b: Deficiency): number {
  switch (key) {
    case 'due':
      return byDue(a, b)
    case 'priority':
      return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    case 'id':
      return (a.deficiency_number ?? 0) - (b.deficiency_number ?? 0)
    case 'title':
      return a.title.localeCompare(b.title)
    case 'status':
      return STATUS_RANK[a.status] - STATUS_RANK[b.status]
  }
}

interface Props {
  organizationId: string
  /** `?deficiency=`: the one open in the sheet (or on its own page, with `full`). */
  deficiencyItem?: string | null
  deficiencyFull?: boolean
  onDeficiencyItemChange?: (id: string | null) => void
  onDeficiencyFullChange?: (full: boolean) => void
}

interface BulkFailure {
  id: string
  title: string
  error: string
}

export default function DeficienciesPage({
  organizationId,
  deficiencyItem = null,
  deficiencyFull = false,
  onDeficiencyItemChange,
  onDeficiencyFullChange,
}: Props): JSX.Element {
  const canEdit = useIsOrgEditor(organizationId)
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const [view, setView] = useState<WorkView>(() =>
    initialView('deficiencies', readAppLocation(window.location.search).deficiencyView, legacyView() ?? 'list'))
  const [status, setStatus] = useState<StatusFilter>('all')
  const [domain, setDomain] = useState('')
  const [riskCode, setRiskCode] = useState('')
  const [overdueOnly, setOverdueOnly] = useState(false)
  const [search, setSearch] = useState('')
  const [sortKey, setSortKey] = useState<SortKey | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [groupBy, setGroupBy] = useState<GroupBy>('status')
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkFailures, setBulkFailures] = useState<BulkFailure[] | null>(null)
  const [raising, setRaising] = useState(false)
  // Owned here, not by the board or the sheet, so a refetch cannot unmount a half-typed note.
  const [completing, setCompleting] = useState<Deficiency | null>(null)
  const [editing, setEditing] = useState<Deficiency | null>(null)
  const [cancelledFolded, setCancelledFolded] = useState(readCollapsed)

  const setFold = (open: boolean) => {
    setCancelledFolded(!open)
    writeCollapsed(!open)
  }

  // `replaceState`: List and Board are one screen shown two ways, not two places.
  // WorkViewSwitch remembers the choice for this screen itself.
  const chooseView = (next: WorkView) => {
    setView(next)
    replaceSearch(withDeficiencyView(window.location.search, next))
  }

  // On arrival and on Back or Forward. Writes only `view`: App owns `tab` and `deficiency`.
  // Arrival waits a microtask: App names the tab in an effect that runs after this one, and its
  // write would otherwise land on top of ours.
  useEffect(() => {
    let live = true
    const sync = () => syncViewFromUrl(setView)
    queueMicrotask(() => {
      if (live) sync()
    })
    window.addEventListener('popstate', sync)
    return () => {
      live = false
      window.removeEventListener('popstate', sync)
    }
  }, [])

  const board = view === 'board'
  const filters = useMemo<DeficiencyFilters>(() => {
    const f: DeficiencyFilters = {}
    if (domain) f.domain = domain
    if (riskCode) f.risk_code = riskCode
    return f
  }, [domain, riskCode])
  const columns = boardStatuses(status)

  // The whole record, for the counts, the filter options and the open deficiency; the same query
  // as the list when no domain or risk is set.
  const all = useDeficiencies(organizationId)
  const listed = useDeficiencies(organizationId, filters)
  const summary = useDeficiencySummary(organizationId)
  const members = useOrgMembersQuery(organizationId)
  const users = members.data

  const today = localIsoDate()
  const counts = useMemo(() => {
    const rows = all.data ?? []
    const by = (s: ActionItemStatus) => rows.filter((d) => d.status === s).length
    return {
      inProgress: by('in_progress'),
      completed: by('completed'),
      cancelled: by('cancelled'),
      overdue: rows.filter((d) => isOverdue(d, today)).length,
    }
  }, [all.data, today])

  const domainOptions = useMemo(() => {
    const open = new Map((summary.data?.by_domain ?? []).map((d) => [d.domain, d.open_count]))
    const codes = [...new Set((all.data ?? []).map((d) => d.domain).filter((d): d is string => !!d))].sort()
    return [
      { value: '', label: 'All domains' },
      ...codes.map((code) => ({ value: code, label: `${code} · ${open.get(code) ?? 0} open` })),
    ]
  }, [all.data, summary.data])

  const riskOptions = useMemo(() => {
    const codes = [...new Set((all.data ?? []).map((d) => d.risk_code).filter((r): r is string => !!r))].sort()
    return [{ value: '', label: 'All risks' }, ...codes.map((code) => ({ value: code, label: code }))]
  }, [all.data])

  const term = search.trim().toLowerCase()
  const visible = useMemo(() => {
    const rows = (listed.data ?? []).filter(
      (d) => columns.includes(d.status) && (!overdueOnly || isOverdue(d, today)) && matchesSearch(d, term),
    )
    const key = sortKey ?? 'due'
    const sign = sortKey && sortDir === 'desc' ? -1 : 1
    return [...rows].sort((a, b) => sign * compare(key, a, b) || byDue(a, b))
  }, [listed.data, columns, overdueOnly, today, term, sortKey, sortDir])
  const filtered = !!(status !== 'all' || domain || riskCode || overdueOnly || term)

  const moves = useDeficiencyMove(organizationId, visible, setCompleting, { optimistic: true })

  /* ── Board ─────────────────────────────────────────────────────────────── */

  const cancelledFoldable = columns.length > 1 && columns.includes('cancelled')
  const adapter = deficiencyBoardAdapter({
    columns,
    canEdit,
    users,
    today,
    move: moves.move,
    onOpen: (d) => onDeficiencyItemChange?.(d.id),
    cancelledFoldable,
  })
  const boardErrors = useMemo(() => deficiencyBoardErrors(visible, moves.errorFor), [visible, moves])
  // What the viewer can see: on the board, not the cards a folded column hides.
  const shown = board && cancelledFoldable && cancelledFolded ? visible.filter((d) => d.status !== 'cancelled') : visible

  /* ── List ──────────────────────────────────────────────────────────────── */

  const listGroups = useMemo<WorkListGroup<Deficiency>[]>(() => {
    const groupOf = (key: string, label: string, rows: Deficiency[], collapsible = false) =>
      ({ key, label, rows, collapsible })
    switch (groupBy) {
      case 'status':
        return columns.map((s) => groupOf(s, STATUS_LABELS[s], visible.filter((d) => d.status === s), !isOpenDeficiency({ status: s })))
      case 'severity':
        return PRIORITIES.map((p) => groupOf(p, PRIORITY_LABELS[p], visible.filter((d) => d.priority === p)))
      case 'owner': {
        const names = new Map<string, Deficiency[]>()
        for (const d of visible) {
          const name = d.owner_user_id ? ownerLabel(d, users) : 'No owner'
          names.set(name, [...(names.get(name) ?? []), d])
        }
        return [...names.entries()]
          .sort(([a], [b]) => (a === 'No owner' ? 1 : b === 'No owner' ? -1 : a.localeCompare(b)))
          .map(([name, rows]) => groupOf(`owner-${name}`, name, rows))
      }
      case 'due':
        return [
          groupOf('overdue', 'Overdue', visible.filter((d) => isOverdue(d, today))),
          groupOf('active', 'Open and in progress', visible.filter((d) => isOpenDeficiency(d) && !isOverdue(d, today))),
          groupOf('closed', 'Closed', visible.filter((d) => !isOpenDeficiency(d)), true),
        ]
    }
  }, [groupBy, columns, visible, users, today])
  const listResetKey = [organizationId, status, domain, riskCode, overdueOnly, term, groupBy].join('|')
  const fold = useWorkListFold(listGroups, listResetKey)

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    else {
      setSortKey(key)
      setSortDir('asc')
    }
  }

  const listColumns: WorkListColumn<Deficiency, SortKey>[] = [
    {
      key: 'deficiency', label: 'DEFICIENCY', className: 'work-list-col-main', sortKey: 'title',
      cell: (d) => (
        <>
          <button
            type="button"
            className="tasks-row-title work-list-title-btn"
            onClick={() => onDeficiencyItemChange?.(d.id)}
            aria-label={d.title}
            title={d.title}
          >
            <span className="tasks-row-title-text">{d.title}</span>
          </button>
          <div className="tasks-row-sub">
            {deficiencyRef(d) && <span className="tasks-task-id">{deficiencyRef(d)}</span>}
            {d.scf_id && <AppLink to={{ kind: 'control', id: d.scf_id }} className="deficiency-subject-id">{d.scf_id}</AppLink>}
            {d.risk_code && <AppLink to={{ kind: 'risk', id: d.risk_code }} className="deficiency-subject-id">{d.risk_code}</AppLink>}
            <span>{sourceLabel(d)}</span>
          </div>
        </>
      ),
    },
    {
      key: 'status', label: 'STATUS', className: 'work-list-col-status', sortKey: 'status',
      cell: (d) => <StatusPill tone={DEFICIENCY_TONES[d.status]} label={STATUS_LABELS[d.status]} />,
    },
    {
      key: 'priority', label: 'PRIORITY', className: 'work-list-col-priority', sortKey: 'priority',
      cell: (d) => <span className={`deficiency-chip deficiency-chip--${d.priority}`}>{PRIORITY_LABELS[d.priority]}</span>,
    },
    {
      key: 'due', label: 'DUE', className: 'work-list-col-due', sortKey: 'due',
      cell: (d) => (
        <>
          <span>{d.completed_date ? `Completed ${formatAuditDate(d.completed_date)}` : d.due_date ? formatAuditDate(d.due_date) : 'None'}</span>
          {isOverdue(d, today) && <span className="deficiency-chip deficiency-chip--overdue">Overdue</span>}
        </>
      ),
    },
    { key: 'owner', label: 'OWNER', className: 'work-list-col-who', cell: (d) => ownerLabel(d, users) },
  ]

  const toggleSelected = (ids: string[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })

  /**
   * One status for every selected deficiency, item by item. Those already there are left alone.
   * Cancelling, or reopening any that are closed, is asked once for the lot. Completing is not
   * offered: each needs its own retest note. What failed stays selected, with the reason.
   */
  const bulkSetStatus = async (target: ActionItemStatus) => {
    const chosen = visible.filter((d) => selected.has(d.id) && d.status !== target)
    if (chosen.length === 0) return
    const reopening = chosen.filter((d) => !isOpenDeficiency(d)).length
    const n = (k: number) => countText(k)
    if (target === 'cancelled') {
      const ok = await confirm({
        title: 'Cancel deficiencies',
        message: `Cancel ${n(chosen.length)}? They stop counting as open. Deficiencies are never deleted; each can be reopened.`,
        confirmLabel: 'Cancel them',
        cancelLabel: 'Keep them',
      })
      if (!ok) return
    } else if (reopening > 0) {
      const ok = await confirm({
        title: 'Reopen deficiencies',
        message: `${reopening === 1 ? 'One is' : `${reopening} are`} completed or cancelled and will be reopened. A completed one loses its retest note and completion date.`,
        confirmLabel: 'Reopen',
      })
      if (!ok) return
    }
    setBulkBusy(true)
    setBulkFailures(null)
    const outcomes = await runBulk(chosen, (d) => updateDeficiency(organizationId, d.id, { status: target }))
    await invalidateDeficiencies(queryClient, organizationId)
    const failed = outcomes.filter((o) => !o.ok)
    setSelected(new Set(failed.map((o) => o.item.id)))
    setBulkFailures(failed.length ? failed.map((o) => ({ id: o.item.id, title: o.item.title, error: o.error ?? 'Not changed' })) : null)
    setBulkBusy(false)
  }

  /* ── The open deficiency ───────────────────────────────────────────────── */

  // Looked up in the unfiltered record, so a filter never closes it. A refresh that drops it
  // (changed elsewhere, or a failed read) keeps the last version shown: an edit half typed in the
  // sheet is not thrown away under the person typing it.
  const lastOpen = useRef<Deficiency | undefined>(undefined)
  const found = deficiencyItem ? (all.data ?? []).find((d) => d.id === deficiencyItem) : undefined
  if (found) lastOpen.current = found
  const openDeficiency = found ?? (lastOpen.current?.id === deficiencyItem ? lastOpen.current : undefined)
  // The pager steps through what is shown, in the order it is shown.
  const order = board ? shown : listGroups.filter((g) => fold.isOpen(g.key)).flatMap((g) => g.rows)
  const detail = (variant: 'sheet' | 'page', id: string) => {
    const index = order.findIndex((d) => d.id === id)
    const step = (by: number) => {
      const next = order[index + by]
      return index >= 0 && next ? () => onDeficiencyItemChange?.(next.id) : undefined
    }
    return (
      <DeficiencyDetail
        variant={variant}
        organizationId={organizationId}
        deficiencyId={id}
        deficiency={openDeficiency}
        loading={all.isLoading}
        users={users}
        canEdit={canEdit}
        position={{ index, total: order.length }}
        onPrev={step(-1)}
        onNext={step(1)}
        onClose={() => onDeficiencyItemChange?.(null)}
        onToggleFull={onDeficiencyFullChange ? () => onDeficiencyFullChange(variant === 'sheet') : undefined}
        move={moves.move}
        isBusy={moves.isBusy}
        errorFor={moves.errorFor}
        onComplete={setCompleting}
        // Closing hands focus back to the card or row of the deficiency last shown.
        returnFocusTo={() => document.querySelector<HTMLElement>(
          `[data-card-id="${CSS.escape(id)}"] .work-card-title, [data-deficiency-id="${CSS.escape(id)}"] .work-list-title-btn`,
        )}
      />
    )
  }

  const completeModal = completing && (
    <DeficiencyCompleteModal
      key={completing.id}
      organizationId={organizationId}
      deficiency={completing}
      onClose={() => setCompleting(null)}
    />
  )

  if (deficiencyItem && deficiencyFull) {
    return (
      <div className="tasks-page deficiencies-page">
        {detail('page', deficiencyItem)}
        {completeModal}
      </div>
    )
  }

  const loadState = listed.isLoading ? (
    <p className="tasks-loading">Loading deficiencies…</p>
  ) : !listed.data ? (
    <div role="alert" className="gov-error">Could not load the deficiencies: {errorText(listed.error)}</div>
  ) : null
  const statValue = (n: number | undefined) => (all.isSuccess ? n : undefined)
  const pickStatus = (s: StatusFilter) => setStatus((cur) => (cur === s ? 'all' : s))

  return (
    <div className="tasks-page tasks-ws deficiencies-page">
      <header className="tasks-ws-head">
        <div className="tasks-ws-titlebar">
          <h1 className="tasks-ws-title">Deficiencies</h1>
          <WorkViewSwitch screen="deficiencies" value={view} onChange={chooseView} />
          {!canEdit && (
            <p className="tasks-readonly-note">Only an editor or admin can raise, edit, complete or cancel a deficiency.</p>
          )}
          <div className="tasks-ws-titlebar-end">
            <FilterSearch value={search} onChange={setSearch} placeholder="Search deficiencies — id, title, control, risk…" />
            {canEdit && (
              <button type="button" className="tasks-new-btn" onClick={() => setRaising(true)}>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M6 1.5v9M1.5 6h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
                Raise deficiency
              </button>
            )}
          </div>
        </div>

        <FilterBar
          ariaLabel="Deficiency filters"
          count={listed.isSuccess ? countText(shown.length) : null}
          countNote={board
            ? (visible.length > shown.length ? ` · ${visible.length - shown.length} cancelled hidden` : null)
            : (fold.hiddenCount > 0 ? ` · ${fold.hiddenCount} closed hidden` : null)}
          end={(
            <>
              {!board && (
                <FilterSelect
                  id="deficiency-group"
                  label="Group"
                  value={groupBy}
                  options={GROUP_OPTIONS}
                  onChange={setGroupBy}
                  allValue="__none__"
                />
              )}
              <SortSelect
                id="deficiency-sort"
                options={(Object.keys(SORT_LABELS) as SortKey[]).filter((k) => k !== 'due').map((k) => ({ value: k, label: SORT_LABELS[k] }))}
                value={sortKey === 'due' ? null : sortKey}
                dir={sortDir}
                defaultLabel="Due date (default)"
                onChange={(key) => {
                  setSortKey(key)
                  setSortDir('asc')
                }}
                onToggleDir={() => setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
              />
            </>
          )}
        >
          <FilterSelect id="deficiency-status" label="Status" value={status} options={STATUS_OPTIONS} onChange={setStatus} />
          <FilterSelect id="deficiency-domain" label="Domain" value={domain} options={domainOptions} onChange={setDomain} allValue="" />
          <FilterSelect id="deficiency-risk" label="Risk" value={riskCode} options={riskOptions} onChange={setRiskCode} allValue="" />
          <label className="deficiency-overdue-toggle">
            <input type="checkbox" checked={overdueOnly} onChange={(e) => setOverdueOnly(e.target.checked)} />
            Overdue only{all.isSuccess ? ` (${counts.overdue})` : ''}
          </label>
        </FilterBar>
      </header>

      <StatStrip
        ariaLabel="Deficiency counts"
        stats={[
          { key: 'open', label: 'OPEN', value: summary.data?.open_total, valueClassName: 'tasks-stat-total', testId: 'deficiency-stat-open', onSelect: () => pickStatus('active'), active: status === 'active' },
          { key: 'material', label: 'MATERIAL OPEN', value: summary.data?.material_open_total, valueClassName: 'tasks-stat-overdue', testId: 'deficiency-stat-material' },
          { key: 'in_progress', label: 'IN PROGRESS', value: statValue(counts.inProgress), valueClassName: 'tasks-stat-in-progress', testId: 'deficiency-stat-in-progress', onSelect: () => pickStatus('in_progress'), active: status === 'in_progress' },
          { key: 'overdue', label: 'OVERDUE', value: statValue(counts.overdue), valueClassName: 'tasks-stat-overdue', testId: 'deficiency-stat-overdue', onSelect: () => setOverdueOnly((o) => !o), active: overdueOnly },
          { key: 'completed', label: 'COMPLETED', value: statValue(counts.completed), valueClassName: 'tasks-stat-completed', testId: 'deficiency-stat-completed', divider: true, onSelect: () => pickStatus('completed'), active: status === 'completed' },
          { key: 'cancelled', label: 'CANCELLED', value: statValue(counts.cancelled), valueClassName: 'tasks-stat-not-started', testId: 'deficiency-stat-cancelled', onSelect: () => pickStatus('cancelled'), active: status === 'cancelled' },
        ]}
      />

      <div className="deficiency-page-body">
        {summary.data && summary.data.unlinked_open > 0 && (
          <p className="gov-muted">
            {summary.data.unlinked_open} open deficienc{summary.data.unlinked_open === 1 ? 'y is' : 'ies are'} not raised
            against a control (a risk alone, or a capability test finding), so {summary.data.unlinked_open === 1 ? 'it has' : 'they have'} no
            control domain.
          </p>
        )}
        {summary.isError && (
          <div role="alert" className="gov-error">Could not load the open counts: {errorText(summary.error)}</div>
        )}
        {members.isError && (
          <div role="alert" className="gov-error">
            Could not load the members, so owners show as unknown: {errorText(members.error)}
          </div>
        )}
        {listed.isError && listed.data && (
          <div role="alert" className="gov-error">
            Could not refresh the deficiencies: {errorText(listed.error)}. Showing the last list loaded.
          </div>
        )}

        {board ? (
          loadState ?? (
            <>
              {/* The board stays when empty: its columns are still where a card can be moved to. */}
              {visible.length === 0 && <p className="deficiency-empty">{emptyText(filtered)}</p>}
              <WorkBoard
                items={visible}
                adapter={adapter}
                savingIds={moves.busyIds}
                errors={boardErrors}
                modalOpen={raising || editing !== null || completing !== null || deficiencyItem !== null}
                pageSize={BOARD_PAGE_SIZE}
                noun={['deficiency', 'deficiencies']}
                className="deficiency-board"
                foldOpen={!cancelledFolded}
                onFoldChange={setFold}
              />
            </>
          )
        ) : (
          <WorkList
            idPrefix="deficiencies"
            className="deficiency-list-frame"
            columns={listColumns}
            groups={listGroups}
            fold={fold}
            sort={{ key: sortKey, dir: sortDir }}
            onSort={handleSort}
            selection={canEdit ? {
              selected,
              canSelect: () => true,
              labelOf: (d) => `Select ${d.title}`,
              onChange: toggleSelected,
              disabled: bulkBusy,
            } : undefined}
            bulkBar={(
              <BulkBar
                count={selected.size}
                busy={bulkBusy}
                label="Change the selected deficiencies"
                onClear={() => {
                  setSelected(new Set())
                  setBulkFailures(null)
                }}
              >
                <label className="tasks-sr-only" htmlFor="deficiency-bulk-status">Set status of the selected deficiencies</label>
                <span className="work-list-bulk-select-wrap">
                  <select
                    id="deficiency-bulk-status"
                    className="work-list-bulk-select"
                    value=""
                    disabled={bulkBusy}
                    onChange={(e) => {
                      if (e.target.value) void bulkSetStatus(e.target.value as ActionItemStatus)
                    }}
                  >
                    <option value="">Set status…</option>
                    <option value="open">Open</option>
                    <option value="in_progress">In progress</option>
                  </select>
                </span>
                <button type="button" className="work-list-bulk-btn" disabled={bulkBusy} onClick={() => void bulkSetStatus('cancelled')}>
                  Cancel…
                </button>
              </BulkBar>
            )}
            notice={bulkFailures && (
              <div className="work-list-bulk-failures" role="alert">
                <div className="work-list-bulk-failures-head">
                  <strong>
                    {bulkFailures.length === 1 ? '1 deficiency was not changed' : `${bulkFailures.length} deficiencies were not changed`}
                  </strong>
                  <span> and {bulkFailures.length === 1 ? 'is' : 'are'} still selected.</span>
                  <button type="button" className="work-list-bulk-failures-close" onClick={() => setBulkFailures(null)} aria-label="Dismiss">
                    ✕
                  </button>
                </div>
                <ul className="work-list-bulk-failures-list">
                  {bulkFailures.map((f) => (
                    <li key={f.id}><span className="work-list-bulk-failures-title">{f.title}</span>: {f.error}</li>
                  ))}
                </ul>
              </div>
            )}
            placeholder={loadState ?? (visible.length === 0 ? <p className="deficiency-empty">{emptyText(filtered)}</p> : undefined)}
            pageSize={LIST_PAGE_SIZE}
            resetKey={listResetKey}
            rowClassName={(d) => (isOverdue(d, today) ? 'work-list-row--overdue' : '')}
            rowAttributes={(d) => ({ 'data-deficiency-id': d.id, 'data-testid': `deficiency-${d.id}` })}
            rowFooter={(d) => {
              const error = moves.errorFor(d)
              const busy = moves.isBusy(d)
              if (!canEdit && !error) return null
              return (
                <>
                  {canEdit && (
                    <div className="deficiency-row-actions">
                      <button type="button" className="btn-secondary btn-small" onClick={() => setEditing(d)} disabled={busy} aria-label={`Edit "${d.title}"`}>
                        Edit
                      </button>
                      {isOpenDeficiency(d) ? (
                        <>
                          <button type="button" className="btn-primary btn-small" onClick={() => setCompleting(d)} disabled={busy} aria-label={`Complete "${d.title}"`}>
                            Complete
                          </button>
                          <button type="button" className="btn-danger btn-small" onClick={() => void moves.move(d, 'cancelled')} disabled={busy} aria-label={`Cancel deficiency "${d.title}"`}>
                            Cancel deficiency
                          </button>
                        </>
                      ) : (
                        <button type="button" className="btn-secondary btn-small" onClick={() => void moves.move(d, 'open')} disabled={busy} aria-label={`Reopen "${d.title}"`}>
                          Reopen
                        </button>
                      )}
                    </div>
                  )}
                  {error && <div className="tasks-row-error" role="alert">{error}</div>}
                </>
              )
            }}
          />
        )}
      </div>

      {raising && <DeficiencyFormModal organizationId={organizationId} onClose={() => setRaising(false)} />}
      {editing && <DeficiencyFormModal organizationId={organizationId} deficiency={editing} onClose={() => setEditing(null)} />}
      {deficiencyItem && detail('sheet', deficiencyItem)}
      {completeModal}
    </div>
  )
}
