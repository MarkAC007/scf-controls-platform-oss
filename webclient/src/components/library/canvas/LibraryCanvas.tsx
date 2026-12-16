// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Control Library canvas: one table over controls or evidence items, cut by
 * facets, grouped and sorted, kept as named views.
 *
 * The page above renders the List | Canvas switch and the In Scope | Full
 * Library selector; everything from the views bar down is here. The model is
 * built once per data load (`useCanvasData`); filters, counts, grouping and the
 * row cap run on that model in memory.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react'
import { toast } from 'react-hot-toast'
import { useQueryClient } from '@tanstack/react-query'
import type { EnrichedControl, ERLFile, FrameworkNameMap } from '../../../types'
import {
  batchAssignTeamToItems,
  createLibraryView,
  deleteLibraryView,
  updateLibraryView,
  type LibrarySavedView,
  type LibraryViewConfig,
} from '../../../data/apiClient'
import { useDebounce } from '../../../hooks/useDebounce'
import { useWorkScope } from '../../../contexts/WorkScopeContext'
import {
  BASIS,
  blankConfig,
  cleanColumns,
  COLUMNS,
  defaultColumns,
  facetCounts,
  filterRows,
  FRESH_LABEL,
  GROUP_LABELS,
  GROUPS_FOR,
  label,
  layoutRows,
  MAX_FILTER_VALUES,
  normalizeConfig,
  OWNER_MY,
  OWNER_NONE,
  SYSTEM_NONE,
  systemLabel,
  queryOf,
  ROW_CAP,
  sameConfig,
  SCRM,
  STARTER_VIEWS,
  todayUtc,
  toCsv,
  toStoredConfig,
  universeSize,
  type CanvasControl,
  type CanvasMode,
  type CanvasModel,
  type CanvasRow,
  type FilterKey,
  type FreshKey,
  type RowsKind,
} from './canvasModel'
import { libraryViewsKey, useCanvasData } from './useCanvasData'
import CanvasFacets from './CanvasFacets'
import CanvasTable from './CanvasTable'
import CanvasSheet from './CanvasSheet'
import CanvasSaveDialog from './CanvasSaveDialog'


export interface LibraryCanvasProps {
  organizationId: string
  mode: CanvasMode
  onModeChange: (mode: CanvasMode, opts?: { replace?: boolean }) => void
  /** A control opened from the canvas is on the page: keep the canvas, out of sight. */
  hidden?: boolean
  /** Accountable teams were changed here: the list keeps its own copy. */
  onTeamsChanged?: () => void
  savedView: string | null
  onSavedViewChange: (viewId: string | null) => void
  controls: EnrichedControl[]
  erlData?: ERLFile
  frameworkNames: FrameworkNameMap
  canEdit: boolean
  canManageTeams: boolean
  onOpenControl: (scfId: string) => void
  onOpenEvidence?: (evidenceId: string) => void
  onScopeAction: (scfId: string, selected: boolean) => Promise<void> | void
}

type TabKind = 'starter' | 'shared' | 'personal' | 'draft'

interface Tab {
  key: string
  name: string
  kind: TabKind
  config: LibraryViewConfig
  saved?: LibrarySavedView
}

const DRAFT_KEY = 'draft:new'
const DRAFT_NAME = 'Untitled view'

const TAB_TITLE: Record<TabKind, string> = {
  starter: 'Starter view: comes with the platform',
  shared: 'Shared with the organisation',
  personal: 'Only you see this view',
  draft: 'Not saved yet',
}

function TabIcon({ kind }: { kind: TabKind }) {
  if (kind === 'starter') {
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M3 1.5h6v9L6 8.2 3 10.5Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      </svg>
    )
  }
  if (kind === 'shared') {
    return (
      <svg width="13" height="12" viewBox="0 0 13 12" fill="none" aria-hidden="true">
        <circle cx="4.5" cy="4" r="2" stroke="currentColor" strokeWidth="1.2" />
        <circle cx="9.3" cy="4.6" r="1.5" stroke="currentColor" strokeWidth="1.2" />
        <path d="M1 10.5c.4-2 1.8-3 3.5-3s3.1 1 3.5 3M8.3 7.8c1.8-.3 3.2.7 3.6 2.7" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <circle cx="6" cy="4" r="2.2" stroke="currentColor" strokeWidth="1.2" />
      <path d="M1.8 10.8c.5-2.2 2.2-3.3 4.2-3.3s3.7 1.1 4.2 3.3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

/** Close a popover on a click outside it or on Escape. */
function useDismiss(open: boolean, close: () => void, ref: RefObject<HTMLElement>) {
  const closeRef = useRef(close)
  closeRef.current = close
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) closeRef.current()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closeRef.current()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, ref])
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`
}

function onlyMine(owner: string[] | undefined): boolean {
  return owner?.length === 1 && owner[0] === OWNER_MY
}

function download(name: string, csv: string) {
  // The byte order mark tells Excel the file is UTF-8, so "Tier 1 · Strategic"
  // and the catalogue's own punctuation arrive as written.
  const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

function csvName(view: string): string {
  const slug = view.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'view'
  return `control-library-${slug}-${new Date().toISOString().slice(0, 10)}.csv`
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : 'Something went wrong.'
}

export default function LibraryCanvas({
  organizationId: orgId,
  mode,
  onModeChange,
  hidden = false,
  onTeamsChanged,
  savedView,
  onSavedViewChange,
  controls,
  erlData,
  frameworkNames,
  canEdit,
  canManageTeams,
  onOpenControl,
  onOpenEvidence,
  onScopeAction,
}: LibraryCanvasProps) {
  const data = useCanvasData(orgId, controls, erlData, frameworkNames)
  const { model, views } = data
  const queryClient = useQueryClient()
  const { scope, setScope } = useWorkScope()

  const [viewKey, setViewKey] = useState<string | null>(null)
  const [config, setConfig] = useState<LibraryViewConfig | null>(null)
  const [base, setBase] = useState<LibraryViewConfig | null>(null)
  const [limit, setLimit] = useState(ROW_CAP)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [sheetKey, setSheetKey] = useState<string | null>(null)
  const [columnsOpen, setColumnsOpen] = useState(false)
  const [assignOpen, setAssignOpen] = useState(false)
  const [dialog, setDialog] = useState<{ kind: 'create' | 'edit'; name: string; shared: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [scopeBusy, setScopeBusy] = useState(false)
  const [top, setTop] = useState<number | null>(null)
  const colsMemory = useRef<Record<RowsKind, string[] | null>>({ controls: null, evidence: null })
  const rootRef = useRef<HTMLDivElement>(null)
  const columnsRef = useRef<HTMLDivElement>(null)
  const assignRef = useRef<HTMLDivElement>(null)
  const today = useMemo(() => todayUtc(), [])
  const viewKeyRef = useRef(viewKey)
  viewKeyRef.current = viewKey

  useDismiss(columnsOpen, () => setColumnsOpen(false), columnsRef)
  useDismiss(assignOpen, () => setAssignOpen(false), assignRef)

  // ── Views ──
  const tabs = useMemo<Tab[]>(() => [
    ...STARTER_VIEWS.map((s) => ({ key: s.key, name: s.name, kind: 'starter' as const, config: s.config })),
    ...views.map((v) => ({
      key: v.id,
      name: v.name,
      kind: (v.is_shared ? 'shared' : 'personal') as TabKind,
      config: normalizeConfig(v.config),
      saved: v,
    })),
  ], [views])
  const defaultKey = model && model.myTeamIds.size > 0 ? 'starter:team-evidence' : 'starter:all'
  const activeTab: Tab | null = viewKey === DRAFT_KEY && base
    ? { key: DRAFT_KEY, name: DRAFT_NAME, kind: 'draft', config: base }
    : tabs.find((t) => t.key === viewKey) ?? null
  const canChange = (v?: LibrarySavedView) => Boolean(v && (v.is_mine || (canManageTeams && v.is_shared)))
  // Saving over a shared view changes what everybody opens: that needs edit
  // rights, the person who saved it included. Without them, Save makes a copy.
  const canSaveOver = (v?: LibrarySavedView) => canChange(v) && Boolean(v && (!v.is_shared || canEdit))
  const activeTeams = useMemo(() => (model?.teams ?? []).filter((t) => !t.archived), [model])

  const live = useMemo(() => (config ? { ...config, mode } : null), [config, mode])
  const dirty = Boolean(live && base && (viewKey === DRAFT_KEY || !sameConfig(live, base)))

  const syncScope = useCallback((owner: string[] | undefined) => {
    const want = onlyMine(owner) ? 'my_teams' : 'everything'
    if (want !== scope) setScope(want)
  }, [scope, setScope])

  const resetView = useCallback(() => {
    setLimit(ROW_CAP)
    setCollapsed(new Set())
    setSelected(new Set())
    setSheetKey(null)
    setColumnsOpen(false)
    setAssignOpen(false)
    colsMemory.current = { controls: null, evidence: null }
    rootRef.current?.querySelectorAll('.canvas-facets, .canvas-table-scroll').forEach((el) => { el.scrollTop = 0 })
  }, [])

  const openTab = useCallback((tab: Tab, how: 'user' | 'initial' | 'external') => {
    // A starter carries no mode of its own when the canvas first opens: the
    // address decides. Chosen by hand, a view brings its mode with it.
    let cfg = how === 'initial' && tab.kind === 'starter' ? { ...tab.config, mode } : tab.config
    // "Showing: My teams | Everything" in the header belongs to the whole app and
    // is remembered. A tab the person clicks moves it, in plain sight. A view the
    // canvas opens by itself (first load, Back, a link) must not: that would
    // filter every other page behind the person's back. There the switch is read
    // instead: set to My teams, it narrows the view as it does every other page.
    if (how !== 'user' && scope === 'my_teams' && !onlyMine(cfg.filters.owner)) {
      cfg = { ...cfg, filters: { ...cfg.filters, owner: [OWNER_MY] } }
    }
    setViewKey(tab.key)
    setConfig(cfg)
    setBase(cfg)
    resetView()
    if (cfg.mode !== mode) onModeChange(cfg.mode, { replace: true })
    if (how === 'user') {
      syncScope(cfg.filters.owner)
      onSavedViewChange(tab.key)
    }
  }, [mode, onModeChange, onSavedViewChange, resetView, scope, syncScope])

  // Open the view the address names, or the default one, once the data is in.
  useEffect(() => {
    if (!data.ready || !model) return
    // No view in the address after the first open: the canvas keeps what is on
    // screen (a new, unsaved view; or the default, even if the person's teams change).
    if (savedView === null && viewKey !== null) return
    // The saved view on screen is gone (deleted, or made private by its owner):
    // what the person has in front of them stays, as an unsaved view.
    if (viewKey && savedView === viewKey && viewKey !== DRAFT_KEY && !tabs.some((t) => t.key === viewKey)) {
      setViewKey(DRAFT_KEY)
      setBase(config)
      onSavedViewChange(null)
      toast('This view is no longer available to you. What is on screen is kept as an unsaved view.')
      return
    }
    const wanted = savedView && tabs.some((t) => t.key === savedView) ? savedView : defaultKey
    if (wanted === viewKey) return
    const tab = tabs.find((t) => t.key === wanted)
    if (tab) openTab(tab, viewKey === null ? 'initial' : 'external')
    // openTab is rebuilt as scope and mode change; only the address and the data should re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.ready, model, savedView, tabs, defaultKey, viewKey])

  // Header "Showing: My teams | Everything" → the owner facet.
  const prevScope = useRef(scope)
  useEffect(() => {
    if (prevScope.current === scope) return
    prevScope.current = scope
    setConfig((cur) => {
      if (!cur) return cur
      const mine = onlyMine(cur.filters.owner)
      if (scope === 'my_teams' && !mine) return { ...cur, filters: { ...cur.filters, owner: [OWNER_MY] } }
      if (scope === 'everything' && mine) {
        const filters = { ...cur.filters }
        delete filters.owner
        return { ...cur, filters }
      }
      return cur
    })
    setLimit(ROW_CAP)
  }, [scope])

  // ── Height: the viewport below whatever sits above the canvas ──
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = () => {
      const scroller = el.closest('.app-content')
      setTop(Math.max(0, Math.round(el.getBoundingClientRect().top + (scroller?.scrollTop ?? 0))))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [data.ready, hidden])

  // ── Rows ──
  const search = useDebounce(config?.search ?? '', 200)
  const query = useMemo(() => (live ? queryOf(live, search) : null), [live, search])
  const rows = useMemo(() => (model && query ? filterRows(model, query) : []), [model, query])
  const counts = useMemo(() => (model && query ? facetCounts(model, query) : {}), [model, query])
  // A row a filter has taken off the view is no longer selected, so "Assign
  // team" and "Export selected" can only reach rows the person can see listed.
  useEffect(() => {
    setSelected((cur) => {
      if (!cur.size) return cur
      const onView = new Set(rows.map((r) => r.key))
      const kept = [...cur].filter((k) => onView.has(k))
      return kept.length === cur.size ? cur : new Set(kept)
    })
  }, [rows])
  const materialCount = useMemo(() => {
    if (!model || !query) return 0
    return filterRows(model, { ...query, materialOnly: false })
      .filter((r) => (r.kind === 'c' ? r.c.material : r.cs.some((c) => c.material))).length
  }, [model, query])
  const layout = useMemo(
    () => (model && live ? layoutRows(model, rows, live, collapsed, limit) : null),
    [model, live, rows, collapsed, limit],
  )
  // The detail sheet steps through every row the view matches, in the order the
  // table shows them, not only the rows drawn so far. Worked out only while a
  // sheet is open.
  const sheetOpen = sheetKey !== null
  const sheetRows = useMemo(() => {
    if (!sheetOpen || !model || !live) return []
    const seen = new Set<string>()
    return layoutRows(model, rows, live, new Set(), Number.POSITIVE_INFINITY).visible
      .filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true)))
  }, [sheetOpen, model, live, rows])
  const sheetIndex = sheetKey ? sheetRows.findIndex((r) => r.key === sheetKey) : -1

  // ── Edits ──
  const edit = (fn: (cur: LibraryViewConfig) => LibraryViewConfig) => {
    setConfig((cur) => (cur ? fn(cur) : cur))
    setLimit(ROW_CAP)
  }

  const setFilter = (key: FilterKey, values: string[]) => {
    edit((cur) => {
      const filters = { ...cur.filters }
      if (values.length) filters[key] = values.slice(0, MAX_FILTER_VALUES)
      else delete filters[key]
      return { ...cur, filters }
    })
    if (key === 'owner') syncScope(values)
  }

  const toggleFilter = (key: FilterKey, value: string) => {
    const cur = config?.filters[key] ?? []
    setFilter(key, cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value])
  }

  const clearAll = () => {
    edit((cur) => ({ ...cur, filters: {}, weight_min: 1, material_only: false, search: '' }))
    syncScope(undefined)
  }

  const setRows = (next: RowsKind) => {
    if (!config || config.rows === next) return
    colsMemory.current[config.rows] = config.columns
    const columns = colsMemory.current[next] ?? defaultColumns(next)
    edit((cur) => ({
      ...cur,
      rows: next,
      columns,
      group_by: cur.group_by && GROUPS_FOR[next].includes(cur.group_by) ? cur.group_by : 'domain',
      sort: null,
    }))
    setSelected(new Set())
    setSheetKey(null)
    setCollapsed(new Set())
  }

  const onSort = (key: string) => {
    edit((cur) => {
      const now = cur.sort ?? { key: 'id', dir: 'asc' as const }
      const dir = now.key === key ? (now.dir === 'asc' ? 'desc' : 'asc') : key === 'weight' ? 'desc' : 'asc'
      return { ...cur, sort: { key, dir } }
    })
  }

  // ── Saving ──
  const putViewInCache = (view: LibrarySavedView) => {
    queryClient.setQueryData<LibrarySavedView[]>(libraryViewsKey(orgId), (old) => {
      const list = old ?? []
      return list.some((v) => v.id === view.id) ? list.map((v) => (v.id === view.id ? view : v)) : [...list, view]
    })
  }

  const saveInPlace = async () => {
    const saved = activeTab?.saved
    if (!live || !saved) return
    setBusy(true)
    try {
      const updated = await updateLibraryView(orgId, saved.id, { config: toStoredConfig(live) })
      putViewInCache(updated)
      // Another tab may have been opened while the save was on its way.
      if (viewKeyRef.current === saved.id) setBase(normalizeConfig(updated.config))
      toast.success(`Saved “${updated.name}”`)
    } catch (err) {
      toast.error(`Could not save the view. ${errorText(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const submitDialog = async (name: string, shared: boolean) => {
    if (!live || !dialog) return
    setBusy(true)
    try {
      if (dialog.kind === 'create') {
        const created = await createLibraryView(orgId, { name, is_shared: shared, config: toStoredConfig(live) })
        putViewInCache(created)
        const cfg = normalizeConfig(created.config)
        setViewKey(created.id)
        setConfig(cfg)
        setBase(cfg)
        onSavedViewChange(created.id)
        toast.success(`Saved “${created.name}”`)
      } else if (activeTab?.saved) {
        // Renaming or sharing a view is not saving it: filters changed on screen
        // stay unsaved until Save view. Only what the dialog changed is sent.
        const saved = activeTab.saved
        const change: { name?: string; is_shared?: boolean } = {}
        if (name !== saved.name) change.name = name
        if (shared !== saved.is_shared) change.is_shared = shared
        if (Object.keys(change).length) {
          const updated = await updateLibraryView(orgId, saved.id, change)
          putViewInCache(updated)
          toast.success(`Saved “${updated.name}”`)
        }
      }
      setDialog(null)
    } catch (err) {
      toast.error(`Could not save the view. ${errorText(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const removeView = async () => {
    const saved = activeTab?.saved
    if (!saved) return
    setBusy(true)
    try {
      await deleteLibraryView(orgId, saved.id)
      setDialog(null)
      const fallback = tabs.find((t) => t.key === defaultKey)
      // Landing on the default view after a delete is the canvas's doing, not a
      // tab the person chose: it must not move the app-wide My teams switch.
      if (fallback) {
        openTab(fallback, 'external')
        onSavedViewChange(fallback.key)
      }
      queryClient.setQueryData<LibrarySavedView[]>(libraryViewsKey(orgId), (old) => (old ?? []).filter((v) => v.id !== saved.id))
      toast.success(`Deleted “${saved.name}”`)
    } catch (err) {
      toast.error(`Could not delete the view. ${errorText(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const newView = () => {
    const cfg = blankConfig(mode)
    setViewKey(DRAFT_KEY)
    setConfig(cfg)
    setBase(cfg)
    resetView()
    syncScope(undefined)
    onSavedViewChange(null)
  }

  const saveClicked = () => {
    if (activeTab?.saved && canSaveOver(activeTab.saved)) {
      void saveInPlace()
      return
    }
    const name = activeTab && activeTab.kind !== 'draft' ? `Copy of ${activeTab.name}` : ''
    setDialog({ kind: 'create', name, shared: false })
  }

  const shareClicked = () => {
    if (activeTab?.saved && canChange(activeTab.saved)) {
      setDialog({ kind: 'edit', name: activeTab.saved.name, shared: true })
    } else {
      const name = activeTab && activeTab.kind !== 'draft' ? `Copy of ${activeTab.name}` : ''
      setDialog({ kind: 'create', name, shared: true })
    }
  }

  // ── Rows on view: export, assign, scope ──
  const exportRows = (which: CanvasRow[], viewName: string) => {
    if (!model || !live) return
    download(csvName(viewName), toCsv(model, which, live.rows, live.columns))
  }

  const allSorted = (): CanvasRow[] => {
    if (!model || !live) return []
    return layoutRows(model, rows, { ...live, group_by: 'none' }, new Set(), Number.POSITIVE_INFINITY).visible
  }

  const assignTeam = async (teamId: string) => {
    if (!model || !live) return
    setAssignOpen(false)
    const isControls = live.rows === 'controls'
    const keys = [...selected]
    const ids = keys
      .map((k) => (isControls ? model.controlById.get(k)?.scopedId : model.evidenceById.get(k)?.trackingId))
      .filter((id): id is string => Boolean(id))
    const skipped = keys.length - ids.length
    const why = isControls ? 'not in scope, so there is no record to assign' : 'not tracked yet, so there is no record to assign'
    if (!ids.length) {
      toast.error(`Nothing assigned: the ${plural(keys.length, isControls ? 'selected control is' : 'selected evidence item is', isControls ? 'selected controls are' : 'selected evidence items are')} ${why}.`)
      return
    }
    setBusy(true)
    try {
      // The server takes 500 records a request.
      for (let at = 0; at < ids.length; at += 500) {
        await batchAssignTeamToItems(orgId, {
          type: isControls ? 'control' : 'evidence',
          team_id: teamId,
          item_ids: ids.slice(at, at + 500),
          is_accountable: true,
        })
      }
      const team = model.teamName.get(teamId) ?? 'the team'
      toast.success(
        `${team} is now accountable for ${plural(ids.length, isControls ? 'control' : 'evidence item')}.`
        + (skipped ? ` ${plural(skipped, 'row')} skipped: ${why}.` : ''),
      )
      setSelected(new Set())
      onTeamsChanged?.()
      await data.refresh()
    } catch (err) {
      await data.refresh()
      toast.error(`Could not assign accountable team. ${errorText(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const scopeFromSheet = async (c: CanvasControl) => {
    setScopeBusy(true)
    try {
      await onScopeAction(c.id, c.inScope)
      await data.refresh()
    } finally {
      setScopeBusy(false)
    }
  }

  // ── Render ──
  const rootStyle = { '--canvas-top': top === null ? undefined : `${top}px` } as CSSProperties

  if (data.error) {
    return (
      <div className="canvas" ref={rootRef} style={rootStyle} hidden={hidden}>
        <div className="canvas-state">
          <b>The canvas could not be loaded.</b>
          <button type="button" className="canvas-btn" onClick={() => void data.refresh()}>Try again</button>
        </div>
      </div>
    )
  }
  if (!model || !live || !layout || !activeTab || !query) {
    return (
      <div className="canvas" ref={rootRef} style={rootStyle} hidden={hidden}>
        <div className="canvas-state" role="status">Loading the canvas…</div>
      </div>
    )
  }

  const thing = live.rows === 'controls' ? 'controls' : 'evidence items'
  const universe = universeSize(model, live.rows, live.mode)

  return (
    <div className="canvas" ref={rootRef} style={rootStyle} hidden={hidden}>
      <ViewsBar
        tabs={tabs}
        active={activeTab}
        dirty={dirty}
        busy={busy}
        canEdit={canEdit}
        canSaveInPlace={Boolean(activeTab.saved && canSaveOver(activeTab.saved))}
        canEditView={canChange(activeTab.saved)}
        onOpen={(tab) => openTab(tab, 'user')}
        onNew={newView}
        onReset={() => {
          if (activeTab.kind === 'draft') newView()
          else openTab(activeTab, 'user')
        }}
        onSave={saveClicked}
        onSaveAs={() => setDialog({ kind: 'create', name: activeTab.kind === 'draft' ? '' : `Copy of ${activeTab.name}`, shared: false })}
        onEdit={() => activeTab.saved && setDialog({ kind: 'edit', name: activeTab.saved.name, shared: activeTab.saved.is_shared })}
        onShare={shareClicked}
        onExport={() => exportRows(allSorted(), activeTab.name)}
      />
      <Summary
        model={model}
        config={live}
        onClear={(key) => {
          if (key === 'weight_min') edit((cur) => ({ ...cur, weight_min: 1 }))
          else if (key === 'material_only') edit((cur) => ({ ...cur, material_only: false }))
          else if (key === 'search') edit((cur) => ({ ...cur, search: '' }))
          else setFilter(key, [])
        }}
        onClearAll={clearAll}
      />
      {data.healthError && (
        <div className="canvas-notice" role="status">
          Evidence freshness could not be read, so every item shows as Not tracked. Reload the page to try again.
        </div>
      )}
      <div className="canvas-body">
        <CanvasFacets
          model={model}
          config={live}
          counts={counts}
          materialCount={materialCount}
          onToggle={toggleFilter}
          onWeightMin={(value) => edit((cur) => ({ ...cur, weight_min: value }))}
          onMaterialOnly={(value) => edit((cur) => ({ ...cur, material_only: value }))}
          onScope={(value) => setFilter('scope', value === 'all' ? [] : [value])}
        />
        <div className="canvas-grid-wrap">
          <div className="canvas-toolbar">
            <span className="canvas-tb-label">Rows</span>
            <div className="canvas-seg" role="group" aria-label="Rows">
              {(['controls', 'evidence'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  className={live.rows === r ? 'active' : undefined}
                  aria-pressed={live.rows === r}
                  onClick={() => setRows(r)}
                >
                  {r === 'controls' ? 'Controls' : 'Evidence items'}
                </button>
              ))}
            </div>
            <span className="canvas-tb-label">Group by</span>
            <select
              className="canvas-select"
              aria-label="Group by"
              value={live.group_by ?? 'none'}
              onChange={(e) => {
                const value = e.target.value
                edit((cur) => ({ ...cur, group_by: value }))
                setCollapsed(new Set())
              }}
            >
              {GROUPS_FOR[live.rows].map((g) => <option key={g} value={g}>{GROUP_LABELS[g]}</option>)}
            </select>
            <div className="canvas-pop-wrap" ref={columnsRef}>
              <button
                type="button"
                className="canvas-btn"
                aria-expanded={columnsOpen}
                aria-haspopup="true"
                onClick={() => setColumnsOpen((v) => !v)}
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                  <rect x="1.5" y="2" width="11" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
                  <path d="M5.2 2v10M8.8 2v10" stroke="currentColor" strokeWidth="1.3" />
                </svg>
                Columns
              </button>
              {columnsOpen && (
                <div className="canvas-pop" role="group" aria-label={`Columns for ${thing}`}>
                  <h4>Columns for {thing}</h4>
                  {COLUMNS[live.rows].map((c) => (
                    <label key={c.key} className="canvas-opt">
                      <input
                        type="checkbox"
                        checked={live.columns.includes(c.key)}
                        disabled={c.fixed}
                        onChange={(e) => {
                          const on = e.target.checked
                          edit((cur) => ({
                            ...cur,
                            columns: cleanColumns(cur.rows, on ? [...cur.columns, c.key] : cur.columns.filter((k) => k !== c.key)),
                          }))
                        }}
                      />
                      <span className="canvas-opt-name">{c.label}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <label className="canvas-search">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                <circle cx="6" cy="6" r="4.2" stroke="currentColor" strokeWidth="1.4" />
                <path d="m9.2 9.2 3.3 3.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
              <input
                type="search"
                placeholder="Search this view: id, name, text"
                aria-label="Search this view"
                maxLength={200}
                value={live.search}
                onChange={(e) => {
                  const value = e.target.value
                  edit((cur) => ({ ...cur, search: value }))
                }}
              />
            </label>
            <span className="canvas-count">
              {rows.length.toLocaleString()} of {universe.toLocaleString()} {thing}
            </span>
          </div>
          <Stats rows={rows} isControls={live.rows === 'controls'} />
          <Callout model={model} config={live} query={query} rows={rows} />
          <div className="canvas-table-scroll">
            <CanvasTable
              model={model}
              config={live}
              layout={layout}
              selected={selected}
              sheetKey={sheetKey}
              today={today}
              empty={(
                <EmptyState
                  model={model}
                  config={live}
                  universe={universe}
                  onShowEverything={clearAll}
                  onFullLibrary={() => onModeChange('full-library')}
                />
              )}
              onSort={onSort}
              onToggleGroup={(id) => setCollapsed((cur) => {
                const next = new Set(cur)
                if (next.has(id)) next.delete(id)
                else next.add(id)
                return next
              })}
              onToggleRow={(key) => setSelected((cur) => {
                const next = new Set(cur)
                if (next.has(key)) next.delete(key)
                else next.add(key)
                return next
              })}
              onToggleAll={(keys, on) => setSelected((cur) => {
                const next = new Set(cur)
                for (const k of keys) {
                  if (on) next.add(k)
                  else next.delete(k)
                }
                return next
              })}
              onOpen={setSheetKey}
              onMore={() => setLimit((n) => n + ROW_CAP)}
            />
          </div>
          <div className="canvas-foot">
            <span className="canvas-attr">
              Control and evidence text: Secure Controls Framework (SCF){data.catalogVersion ? ` ${data.catalogVersion}` : ''}, shown verbatim with attribution to the SCF Council.{' '}
              <a href="https://securecontrolsframework.com" target="_blank" rel="noopener noreferrer">securecontrolsframework.com</a>
            </span>
          </div>
        </div>
      </div>
      {selected.size > 0 && (
        <div className="canvas-bulk" role="region" aria-label="Selected rows">
          <span>{selected.size.toLocaleString()} selected</span>
          {canManageTeams && activeTeams.length > 0 && (
            <div className="canvas-pop-wrap" ref={assignRef}>
              <button
                type="button"
                className="canvas-bulk-btn"
                aria-expanded={assignOpen}
                aria-haspopup="true"
                disabled={busy}
                onClick={() => setAssignOpen((v) => !v)}
              >
                Assign team
              </button>
              {assignOpen && (
                <div className="canvas-pop canvas-pop-up" role="menu" aria-label="Make a team accountable">
                  <h4>Make accountable</h4>
                  {activeTeams.map((t) => (
                    <button key={t.id} type="button" role="menuitem" className="canvas-menu-item" onClick={() => void assignTeam(t.id)}>
                      {t.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            className="canvas-bulk-btn"
            onClick={() => exportRows(allSorted().filter((r) => selected.has(r.key)), `${activeTab.name} selected`)}
          >
            Export selected
          </button>
          <button type="button" className="canvas-bulk-btn" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      )}
      {!hidden && sheetIndex >= 0 && (
        <CanvasSheet
          model={model}
          rows={sheetRows}
          index={sheetIndex}
          today={today}
          catalogVersion={data.catalogVersion}
          canEdit={canEdit}
          scopeBusy={scopeBusy}
          onClose={() => setSheetKey(null)}
          onStep={(delta) => {
            const next = sheetRows[sheetIndex + delta]
            if (next) setSheetKey(next.key)
          }}
          onOpenControl={onOpenControl}
          onOpenEvidence={onOpenEvidence}
          onScope={(c) => void scopeFromSheet(c)}
        />
      )}
      {!hidden && dialog && (
        <CanvasSaveDialog
          kind={dialog.kind}
          initialName={dialog.name}
          initialShared={dialog.shared}
          canShare={canEdit || (dialog.kind === 'edit' && Boolean(activeTab.saved?.is_shared && activeTab.saved.is_mine))}
          nameLocked={dialog.kind === 'edit' && Boolean(activeTab.saved?.is_shared) && !canEdit}
          shareLocked={dialog.kind === 'edit' && Boolean(activeTab.saved?.is_shared && !activeTab.saved.is_mine)}
          canDelete={dialog.kind === 'edit' && canChange(activeTab.saved)}
          busy={busy}
          onCancel={() => setDialog(null)}
          onSubmit={(name, shared) => void submitDialog(name, shared)}
          onDelete={() => void removeView()}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

interface ViewsBarProps {
  tabs: Tab[]
  active: Tab
  dirty: boolean
  busy: boolean
  canEdit: boolean
  canSaveInPlace: boolean
  /** Rename, share, make private or delete: the owner, or an admin for a shared view. */
  canEditView: boolean
  onOpen: (tab: Tab) => void
  onNew: () => void
  onReset: () => void
  onSave: () => void
  onSaveAs: () => void
  onEdit: () => void
  onShare: () => void
  onExport: () => void
}

function ViewsBar({
  tabs,
  active,
  dirty,
  busy,
  canEdit,
  canSaveInPlace,
  canEditView,
  onOpen,
  onNew,
  onReset,
  onSave,
  onSaveAs,
  onEdit,
  onShare,
  onExport,
}: ViewsBarProps) {
  const shown = active.kind === 'draft' ? [...tabs, active] : tabs
  const title = (tab: Tab) => {
    if (tab.kind === 'shared' && tab.saved && !tab.saved.is_mine && tab.saved.owner_name) {
      return `${TAB_TITLE.shared} by ${tab.saved.owner_name}`
    }
    return TAB_TITLE[tab.kind]
  }
  return (
    <section className="canvas-views-bar">
      <span className="canvas-views-label">Views</span>
      <div className="canvas-view-tabs">
        <div className="canvas-view-tablist" role="tablist" aria-label="Saved views">
          {shown.map((tab) => {
            const isActive = tab.key === active.key
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`canvas-view-tab${isActive ? ' active' : ''}`}
                title={title(tab)}
                onClick={() => { if (!isActive) onOpen(tab) }}
              >
                <TabIcon kind={tab.kind} />
                {tab.name}
                {isActive && dirty && <span className="canvas-dot" title="Changed since it was saved" />}
              </button>
            )
          })}
        </div>
        <button type="button" className="canvas-view-tab add" onClick={onNew}>+ New view</button>
      </div>
      <div className="canvas-views-actions">
        {dirty && (
          <>
            <span className="canvas-unsaved">{active.kind === 'draft' ? 'Not saved' : 'Changed'}</span>
            <button type="button" className="canvas-btn ghost" onClick={onReset}>Reset</button>
            {canSaveInPlace && (
              <button type="button" className="canvas-btn" disabled={busy} onClick={onSaveAs}>Save as new view</button>
            )}
            <button type="button" className="canvas-btn primary" disabled={busy} onClick={onSave}>Save view</button>
          </>
        )}
        {canEditView && <button type="button" className="canvas-btn" onClick={onEdit}>Edit view</button>}
        {canEdit && <button type="button" className="canvas-btn" onClick={onShare}>Share</button>}
        <button type="button" className="canvas-btn" onClick={onExport}>Export CSV</button>
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------

type ClearKey = FilterKey | 'weight_min' | 'material_only' | 'search'

function Summary({
  model,
  config,
  onClear,
  onClearAll,
}: {
  model: CanvasModel
  config: LibraryViewConfig
  onClear: (key: ClearKey) => void
  onClearAll: () => void
}) {
  const f = config.filters
  const tokens: { key: ClearKey; label: string; value: string }[] = []
  const add = (key: ClearKey, text: string, value: string) => tokens.push({ key, label: text, value })
  const ownerName = (v: string) => (v === OWNER_MY ? 'My teams' : v === OWNER_NONE ? 'No accountable team' : model.teamName.get(v) ?? v)
  if (f.owner?.length) add('owner', 'owned by', f.owner.map(ownerName).join(' or '))
  if (f.impl?.length) add('impl', 'implementation', f.impl.map(label).join(' or '))
  if (f.pptdf?.length) add('pptdf', 'applicability', f.pptdf.join(' or '))
  if (f.csf?.length) add('csf', 'CSF function', f.csf.join(' or '))
  if (f.scrm?.length) add('scrm', 'SCRM focus', SCRM.filter((t) => f.scrm?.includes(t.value)).map((t) => t.label).join(' or '))
  if (f.domain?.length) add('domain', 'domain', f.domain.join(', '))
  if (config.weight_min > 1) add('weight_min', 'weighting', `${config.weight_min} or more`)
  if (config.material_only) add('material_only', 'materiality', 'Material only')
  if (f.framework?.length) add('framework', 'framework', f.framework.map((id) => model.frameworkLabel.get(id) ?? id).join(' or '))
  if (f.basis?.length) add('basis', 'basis', f.basis.map((v) => BASIS.find((b) => b.value === v)?.label ?? v).join(' or '))
  if (f.system?.length) add('system', 'collected from', f.system.map(systemLabel).join(' or '))
  if (f.fresh?.length) add('fresh', 'evidence freshness', f.fresh.map((v) => FRESH_LABEL.get(v as FreshKey) ?? v).join(' or '))
  const scope = f.scope?.[0]
  if (config.search.trim()) add('search', 'search', `“${config.search.trim()}”`)
  if (config.mode === 'full-library' && scope) add('scope', 'scope', scope === 'in' ? 'In scope' : 'Out of scope')

  return (
    <section className="canvas-summary" aria-live="polite">
      <span className="canvas-lead">Showing</span>
      <span className="canvas-tok fixed"><b>{config.rows === 'controls' ? 'Controls' : 'Evidence items'}</b></span>
      <span className="canvas-lead">from</span>
      <span className="canvas-tok fixed"><b>{config.mode === 'in-scope' ? 'controls in scope' : 'the full library'}</b></span>
      {tokens.length ? (
        <>
          <span className="canvas-lead">where</span>
          {tokens.map((t) => (
            <span key={t.key} className="canvas-tok">
              <span className="canvas-tok-k">{t.label}</span>
              <b>{t.value}</b>
              <button type="button" aria-label={`Remove ${t.label} filter`} onClick={() => onClear(t.key)}>×</button>
            </span>
          ))}
          <button type="button" className="canvas-clear" onClick={onClearAll}>Clear filters</button>
        </>
      ) : (
        <span className="canvas-lead">with no filters. Tick anything on the left to narrow it.</span>
      )}
    </section>
  )
}

// ---------------------------------------------------------------------------

function Stats({ rows, isControls }: { rows: CanvasRow[]; isControls: boolean }) {
  type Stat = [string, number, string?] | '|'
  let stats: Stat[]
  if (isControls) {
    const cs = rows.flatMap((r) => (r.kind === 'c' ? [r.c] : []))
    const asked = new Set(cs.flatMap((c) => c.ev))
    stats = [
      ['Controls', cs.length],
      ['Implemented', cs.filter((c) => c.impl === 'implemented' || c.impl === 'monitored').length],
      ['Not started', cs.filter((c) => c.inScope && c.impl === 'not_started').length, 'warn'],
      ['Material', cs.filter((c) => c.material).length, 'warn'],
      ['Evidence items asked', asked.size, 'info'],
      '|',
      ['At risk', cs.filter((c) => c.impl === 'at_risk').length, 'bad'],
      ['No accountable team', cs.filter((c) => c.inScope && !c.accountable).length, 'bad'],
    ]
  } else {
    const es = rows.flatMap((r) => (r.kind === 'e' ? [r.e] : []))
    const supported = new Set(rows.flatMap((r) => (r.kind === 'e' ? r.cs.map((c) => c.id) : [])))
    stats = [
      ['Evidence items', es.length],
      ['Controls supported', supported.size, 'info'],
      ['Fresh', es.filter((e) => e.fresh === 'green').length],
      ['Stale', es.filter((e) => e.fresh === 'amber').length, 'warn'],
      '|',
      ['Critical', es.filter((e) => e.fresh === 'red').length, 'bad'],
      ['No accountable team', es.filter((e) => e.anyInScope && !e.accountable).length, 'bad'],
    ]
  }
  return (
    <div className="canvas-stats">
      {stats.map((s, i) => (s === '|'
        ? <div key={`div-${i}`} className="canvas-stat-div" />
        : (
          <div key={s[0]} className={`canvas-stat${s[1] && s[2] ? ` ${s[2]}` : ''}`}>
            <div className="canvas-stat-v">{s[1].toLocaleString()}</div>
            <div className="canvas-stat-l">{s[0]}</div>
          </div>
        )))}
    </div>
  )
}

function Callout({
  model,
  config,
  query,
  rows,
}: {
  model: CanvasModel
  config: LibraryViewConfig
  query: ReturnType<typeof queryOf>
  rows: CanvasRow[]
}) {
  const systems = config.filters.system ?? []
  // The callout is about one named system; "No system recorded" is not one.
  const system = systems.length === 1 && systems[0] !== SYSTEM_NONE ? systems[0] : null
  const numbers = useMemo(() => {
    if (!system) return null
    const evRows = config.rows === 'evidence' ? rows : filterRows(model, { ...query, rows: 'evidence' })
    const controls = new Set<string>()
    const teams = new Set<string>()
    for (const r of evRows) {
      if (r.kind !== 'e') continue
      for (const c of r.cs) controls.add(c.id)
      if (r.e.accountable) teams.add(r.e.accountable)
    }
    return { items: evRows.length, controls: controls.size, teams: teams.size }
  }, [system, config.rows, rows, model, query])
  if (!system || !numbers) return null
  const one = numbers.items === 1
  const where = config.mode === 'in-scope' ? ' in scope' : ''
  return (
    <div className="canvas-callout">
      <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">
        <path d="M6 16.5h9.5a3.5 3.5 0 0 0 .6-6.95A5 5 0 0 0 6.4 8.3 4.1 4.1 0 0 0 6 16.5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      </svg>
      <div>
        <h3>Evidence collected from {system}</h3>
        <p>
          <b>{plural(numbers.items, 'evidence item')}</b> in this view {one ? 'is' : 'are'} collected from {system} today.
          {numbers.items > 0 && (
            <>
              {' '}{one ? 'It supports' : 'They support'} <b>{plural(numbers.controls, 'control')}</b>{where}
              {numbers.teams > 0
                ? <> and {one ? 'falls' : 'fall'} to <b>{plural(numbers.teams, 'team')}</b>.</>
                : <>, and no team is accountable for {one ? 'it' : 'them'} yet.</>}
              {' '}If {system} is replaced, each one needs a new source.
              {config.rows === 'evidence'
                ? ' The control named beside each item is the reason it is asked for; open a row to read the control in full.'
                : ' Switch Rows to Evidence items to see each one.'}
            </>
          )}
        </p>
      </div>
    </div>
  )
}

function EmptyState({
  model,
  config,
  universe,
  onShowEverything,
  onFullLibrary,
}: {
  model: CanvasModel
  config: LibraryViewConfig
  universe: number
  onShowEverything: () => void
  onFullLibrary: () => void
}) {
  const thing = config.rows === 'controls' ? 'controls' : 'evidence items'
  if (config.mode === 'in-scope' && universe === 0) {
    return (
      <div className="canvas-empty">
        <b>No controls are in scope yet</b>
        Switch to Full Library to see the whole catalogue and choose what applies.
        <button type="button" className="canvas-btn" onClick={onFullLibrary}>Open Full Library</button>
      </div>
    )
  }
  if (config.filters.owner?.includes(OWNER_MY) && model.myTeamIds.size === 0) {
    return (
      <div className="canvas-empty">
        <b>You are not on a team yet</b>
        This view shows the work of your teams. An administrator can add you to a team; until then, show everything instead.
        <button type="button" className="canvas-btn" onClick={onShowEverything}>Show everything</button>
      </div>
    )
  }
  return (
    <div className="canvas-empty">
      <b>Nothing matches this view</b>
      {config.search.trim()
        ? `No ${thing} match the search together with the filters ticked on the left.`
        : `No ${thing} pass every filter ticked on the left. Remove one, or show everything.`}
      <button type="button" className="canvas-btn" onClick={onShowEverything}>Show everything</button>
    </div>
  )
}
