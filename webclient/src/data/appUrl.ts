// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The app's URL vocabulary — every query parameter that names a location.
 *
 * This app selects screens from `activeTab` state and deliberately uses no
 * router library (`react-router-dom` was removed in 2026-09 — it drove
 * nothing). Rather than give one the wheel, the address bar mirrors that
 * state: `?tab=` names the screen, and each screen that has sub-state of its
 * own adds parameters it alone owns.
 *
 * Everything here is pure except the three helpers at the bottom: takes a
 * search string, returns data or a new search string. No React. The components
 * decide *when* to write and whether to push or replace; this module decides
 * only *what* the URL says.
 */

/**
 * Tabs whose name is honoured in `?tab=` — every destination the sidebar
 * offers, except the one the bare path already names (see `DEFAULT_TAB`).
 *
 * #785 opened this list with two entries and left the rest of the app writing
 * nothing to the address bar: eleven screens that refresh back to the
 * dashboard, cannot be bookmarked and cannot be sent to a colleague (#810).
 *
 * A `tab` naming anything not on this list is still ignored rather than
 * obeyed, so a mangled address bar lands on the dashboard rather than on a
 * blank screen. The two platform tabs are here because both pages gate
 * themselves on `is_platform_admin` and refuse to render for anyone else —
 * naming them in the URL is not a way past the sidebar's filter.
 *
 * Kept in sidebar order so a reader can check it against `Sidebar.tsx`.
 */
export const SYNCED_TABS = [
  // Overview
  'journey',
  'capability-posture',
  // Controls & Frameworks
  'library',
  'mapping-matrix',
  'scoping',
  'deficiencies',
  'capability-tests',
  // Risk & Third Party
  'risk-register',
  'vendors',
  // Evidence
  'evidence',
  // Documents
  'documents',
  'isms',
  // Operations
  'tasks',
  'systems',
  'users',
  // Admin
  'engagements',
  'webhooks',
  'audit-log',
  'catalog-changelog',
  'consultant-portal',
  'settings',
  // Platform (each page gates itself on is_platform_admin)
  'platform-catalog',
  'platform-tenants',
] as const
export type SyncedTab = (typeof SYNCED_TABS)[number]

/** The evidence workspace's two sub-screens. */
export const EVIDENCE_VIEWS = ['dashboard', 'workspace'] as const
export type EvidenceView = (typeof EVIDENCE_VIEWS)[number]
export const LIBRARY_MODES = ['in-scope', 'full-library'] as const
export type LibraryMode = (typeof LIBRARY_MODES)[number]
export const DEFAULT_LIBRARY_MODE: LibraryMode = 'in-scope'

/**
 * How the Control Library is presented: the list, or the canvas (a grid the
 * reader filters, groups and saves as a named view). A second axis beside
 * `LibraryMode`, not a third mode: either presentation works in either mode.
 */
export const LIBRARY_VIEWS = ['list', 'canvas'] as const
export type LibraryView = (typeof LIBRARY_VIEWS)[number]
export const DEFAULT_LIBRARY_VIEW: LibraryView = 'list'
/** The deficiencies page's two presentations of one record (#1155). */
export const DEFICIENCY_VIEWS = ['list', 'board'] as const
export type DeficiencyView = (typeof DEFICIENCY_VIEWS)[number]
/** The Analytics screen's sub-tabs; `all-organisations` is offered only to someone in two or more
 * organisations (phase 3 B3). Never name one `dashboard` or `workspace`: `evidenceView` is read on every tab. */
export const ANALYTICS_VIEWS = ['isms-metrics', 'capability-posture', 'all-organisations'] as const
export type AnalyticsView = (typeof ANALYTICS_VIEWS)[number]
/** The ISMS profile's sections, addressable as `?section=`. */
export const ISMS_SECTIONS = [
  'scope', 'context_issues', 'interested_parties', 'objectives', 'communication_plan', 'audit_programme',
] as const
export type IsmsSectionParam = (typeof ISMS_SECTIONS)[number]

/** Where the app lands when the URL names nothing it recognises. */
export const DEFAULT_TAB = 'dashboard'
export const DEFAULT_EVIDENCE_VIEW: EvidenceView = 'dashboard'
export const DEFAULT_ANALYTICS_VIEW: AnalyticsView = 'isms-metrics'

/**
 * Every screen the app can be on: the synced tabs plus the landing screen,
 * which is addressed by the bare path and so never appears in `?tab=`.
 *
 * `App` passes its own `Tab` union here, so a destination added to the sidebar
 * without being added to `SYNCED_TABS` fails to compile rather than silently
 * joining the set of screens with no address.
 */
export type AppTab = SyncedTab | typeof DEFAULT_TAB

/**
 * The full `Tab` union — every screen id the app recognises.
 * Identical to `AppTab`; exported under this alias so Header and test files can
 * import the type without importing from App.tsx (which would create a cycle).
 */
export type Tab = AppTab

/**
 * Human-readable display label for each tab.
 *
 * Titles match the nav display labels shown in the Sidebar so the utility bar
 * and the sidebar always agree. The `satisfies` assertion is the exhaustiveness
 * check: adding a new tab to the `Tab` union without adding it here is a
 * compile error.
 */
export const TAB_TITLES = {
  'dashboard':          'Dashboard',
  'journey':            'Journey',
  'capability-posture': 'Analytics',
  'library':            'Control Library',
  'mapping-matrix':     'Framework Mappings',
  'scoping':            'Framework Scoping',
  'deficiencies':       'Deficiencies (POA&M)',
  'capability-tests':   'Capability Tests',
  'risk-register':      'Risk Register',
  'vendors':            'Vendor Inventory',
  'evidence':           'Evidence',
  'documents':          'Generated Documents',
  'isms':               'ISMS Profile',
  'tasks':              'Task Management',
  'systems':            'Systems Registry',
  'users':              'User Management',
  'engagements':        'Audit Engagements',
  'webhooks':           'Webhooks',
  'audit-log':          'Audit Log',
  'catalog-changelog':  'Catalog Changelog',
  'consultant-portal':  'Consultant Portal',
  'settings':           'Org Settings',
  'platform-catalog':   'Platform Catalog',
  'platform-tenants':   'Platform Tenants',
} satisfies Record<Tab, string>

export const PARAM_TAB = 'tab'
export const PARAM_EVIDENCE_VIEW = 'view'
export const PARAM_EVIDENCE_ITEM = 'item'
export const PARAM_LIBRARY_ITEM = 'item'
export const PARAM_LIBRARY_MODE = 'mode'
/**
 * `?view=canvas` on the library tab. The literal `view` is shared with
 * evidence, tasks, deficiencies and analytics; each reads it only on its own
 * tab, and no library value is also an evidence view.
 */
export const PARAM_LIBRARY_VIEW = 'view'
/** The canvas view that is open: a starter view's key or a saved view's id. */
export const PARAM_LIBRARY_SAVED_VIEW = 'saved'
export const PARAM_RISK_ITEM = 'risk'
export const PARAM_VENDOR_ITEM = 'vendor'
export const PARAM_SYSTEM_ITEM = 'system'
export const PARAM_TASK_ITEM = 'task'
/**
 * An open record shown as a full page rather than in the slide-over (`DetailSheet`).
 *
 * `?tab=tasks&task=<id>` opens the task in the sheet over the list or board it came from;
 * `&full=1` opens the same task as its own page. The same literal serves `deficiency=<id>`
 * and `test=<id>` on their tabs. It means something only beside its tab's open record, and
 * it leaves when that record closes (`withTaskItem(…, null)` and its siblings drop it).
 */
export const PARAM_DETAIL_FULL = 'full'
/** The deficiency whose detail is open on the deficiencies tab (the slide-over, or the page with `full`). */
export const PARAM_DEFICIENCY_ITEM = 'deficiency'
/**
 * The Task Management list's own state: board or list, whose tasks, the filters, the sort and the search.
 * `status`, `team` and `view`-style literals are shared with other tabs on the usual terms:
 * each is read only on its own tab and leaves with it (`TAB_OWNED_PARAMS`).
 */
export const PARAM_TASK_SCOPE = 'scope'
export const PARAM_TASK_STATUS = 'status'
export const PARAM_TASK_TYPE = 'type'
export const PARAM_TASK_TEAM = 'team'
export const PARAM_TASK_SORT = 'sort'
export const PARAM_TASK_SORT_DIR = 'dir'
export const PARAM_TASK_SEARCH = 'q'
/** Board or list. The evidence, deficiencies and analytics tabs read the same literal for their own views. */
export const PARAM_TASK_VIEW = 'view'
const TASK_LIST_PARAMS = [
  PARAM_TASK_VIEW, PARAM_TASK_SCOPE, PARAM_TASK_STATUS, PARAM_TASK_TYPE, PARAM_TASK_TEAM,
  PARAM_TASK_SORT, PARAM_TASK_SORT_DIR, PARAM_TASK_SEARCH,
] as const

export const TASK_VIEWS = ['list', 'board'] as const
export type TaskView = (typeof TASK_VIEWS)[number]

export const TASK_SCOPES = ['mine', 'all'] as const
export type TaskScope = (typeof TASK_SCOPES)[number]
export const TASK_STATUS_FILTERS = ['all', 'not_started', 'in_progress', 'completed', 'wont_do'] as const
export type TaskStatusFilter = (typeof TASK_STATUS_FILTERS)[number]
export const TASK_TYPE_FILTERS = [
  'all', 'feasibility', 'setup', 'collection', 'review', 'documentation', 'issue', 'measurement',
] as const
export type TaskTypeFilter = (typeof TASK_TYPE_FILTERS)[number]
export const TASK_SORT_KEYS = ['evidence', 'title', 'type', 'status', 'priority', 'due', 'created', 'team'] as const
export type TaskSortKey = (typeof TASK_SORT_KEYS)[number]
export type TaskSortDir = 'asc' | 'desc'

/** What the Task Management list is showing. The defaults are what a bare `?tab=tasks` means. */
export interface TaskListState {
  /** The grouped list, or the board with a column per status. */
  view: TaskView
  scope: TaskScope
  status: TaskStatusFilter
  type: TaskTypeFilter
  /** A team id, or 'all'. */
  team: string
  /** null keeps the server's order (due date, soonest first). */
  sort: TaskSortKey | null
  dir: TaskSortDir
  search: string
}

export const DEFAULT_TASK_LIST_STATE: TaskListState = {
  view: 'list', scope: 'mine', status: 'all', type: 'all', team: 'all', sort: null, dir: 'asc', search: '',
}

/** A team id is a UUID. Anything else in `team` reads as every team, so it never reaches a filter. */
const TEAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readTaskListState(p: URLSearchParams): TaskListState {
  const pick = <T extends string>(allowed: readonly T[], key: string, fallback: T): T =>
    allowed.find(v => v === p.get(key)) ?? fallback
  const team = p.get(PARAM_TASK_TEAM)?.trim() ?? ''
  const sort = TASK_SORT_KEYS.find(k => k === p.get(PARAM_TASK_SORT)) ?? null
  return {
    view: pick(TASK_VIEWS, PARAM_TASK_VIEW, DEFAULT_TASK_LIST_STATE.view),
    scope: pick(TASK_SCOPES, PARAM_TASK_SCOPE, DEFAULT_TASK_LIST_STATE.scope),
    status: pick(TASK_STATUS_FILTERS, PARAM_TASK_STATUS, 'all'),
    type: pick(TASK_TYPE_FILTERS, PARAM_TASK_TYPE, 'all'),
    team: TEAM_ID.test(team) ? team : 'all',
    sort,
    // A direction with no sort key means nothing, so it is not read.
    dir: sort && p.get(PARAM_TASK_SORT_DIR) === 'desc' ? 'desc' : 'asc',
    search: p.get(PARAM_TASK_SEARCH) ?? '',
  }
}
export const PARAM_CAPABILITY_TEST_ITEM = 'test'
/**
 * The same literal as `PARAM_EVIDENCE_VIEW`, on purpose: each is read only on
 * its own tab and leaves with it (`TAB_OWNED_PARAMS`), so they never meet.
 * `PARAM_ANALYTICS_VIEW` is the third owner of the literal, on the same terms.
 */
export const PARAM_DEFICIENCY_VIEW = 'view'
export const PARAM_ANALYTICS_VIEW = 'view'
export const PARAM_ISMS_SECTION = 'section'
export const PARAM_ISMS_OBJECTIVE = 'objective'
/** The ISMS metric whose detail screen is open, on the Analytics tab. */
export const PARAM_ISMS_METRIC = 'metric'

/** An objective id is a UUID. Anything else in `metric` reads as no metric, so it never reaches an API path. */
const OBJECTIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function asObjectiveId(raw: string | null): string | null {
  const v = raw?.trim() ?? ''
  return OBJECTIVE_ID.test(v) ? v : null
}
/** The ISMS metrics dashboard's filters, on the Analytics tab. */
export const PARAM_ISMS_FILTER_TEAM = 'team'
export const PARAM_ISMS_FILTER_CLAUSE = 'clause'
export const PARAM_ISMS_FILTER_STATUS = 'status'
const ISMS_FILTER_PARAMS = [PARAM_ISMS_FILTER_TEAM, PARAM_ISMS_FILTER_CLAUSE, PARAM_ISMS_FILTER_STATUS] as const

/** The dashboard filters; '' is "any". Values are not checked here: the dashboard ignores one it does not know. */
export interface IsmsMetricFilters { team: string; clause: string; status: string }

/**
 * Parameters that belong to a tab and must leave with it.
 *
 * A `doc` left behind on another screen's URL reopens that document on the
 * next reload; an `item` left behind does the same to an evidence or library
 * item. Both evidence and library use the literal param name `item`, but they
 * are tab-scoped by this mechanism — switching tabs clears the outgoing tab's
 * params, so `item` from one tab never bleeds into the other. Tabs absent from
 * this map own no parameters beyond `tab` itself.
 */
export const TAB_OWNED_PARAMS: Partial<Record<SyncedTab, readonly string[]>> = {
  documents: ['doc', 'mode'],
  evidence: [PARAM_EVIDENCE_VIEW, PARAM_EVIDENCE_ITEM],
  library: [PARAM_LIBRARY_MODE, PARAM_LIBRARY_ITEM, PARAM_LIBRARY_VIEW, PARAM_LIBRARY_SAVED_VIEW],
  'risk-register': [PARAM_RISK_ITEM],
  vendors: [PARAM_VENDOR_ITEM],
  systems: [PARAM_SYSTEM_ITEM],
  tasks: [PARAM_TASK_ITEM, PARAM_DETAIL_FULL, ...TASK_LIST_PARAMS],
  'capability-tests': [PARAM_CAPABILITY_TEST_ITEM, PARAM_DETAIL_FULL],
  deficiencies: [PARAM_DEFICIENCY_VIEW, PARAM_DEFICIENCY_ITEM, PARAM_DETAIL_FULL],
  'capability-posture': [PARAM_ANALYTICS_VIEW, PARAM_ISMS_METRIC, ...ISMS_FILTER_PARAMS],
  isms: [PARAM_ISMS_SECTION, PARAM_ISMS_OBJECTIVE],
}

export interface AppLocation {
  /** The synced tab the URL names, or null for "the usual landing screen". */
  tab: SyncedTab | null
  /** Which evidence sub-screen, resolved. Only meaningful when tab is evidence. */
  evidenceView: EvidenceView
  /** The evidence item to select, or null. Only meaningful when tab is evidence. */
  evidenceItem: string | null
  /** The library control to deep-link, or null. Only meaningful when tab is library. */
  libraryItem: string | null
  /** Primary Control Library presentation, bookmarkable as ?mode=. */
  libraryMode: LibraryMode
  /** List or canvas, bookmarkable as ?view=. Only meaningful when tab is library. */
  libraryView: LibraryView
  /** The canvas view that is open, or null for the default. Only on the library tab. */
  librarySavedView: string | null
  /** The risk assessment to deep-link, or null. Only meaningful when tab is risk-register. */
  riskItem: string | null
  /** The vendor to deep-link, or null. Only meaningful when tab is vendors. */
  vendorItem: string | null
  /** The system to deep-link, or null. Only meaningful when tab is systems. */
  systemItem: string | null
  /** The task to deep-link, or null. Only meaningful when tab is tasks. */
  taskItem: string | null
  /** The Task Management list's scope, filters, sort and search. The defaults off the tasks tab. */
  taskList: TaskListState
  /** The capability test to open, or null. Only meaningful when tab is capability-tests. */
  capabilityTestItem: string | null
  /** The deficiency to open, or null. Only meaningful when tab is deficiencies. */
  deficiencyItem: string | null
  /**
   * The open record (task, deficiency or capability test) is shown as a full page rather
   * than in the slide-over. False whenever the tab has no record open.
   */
  detailFull: boolean
  /**
   * List or Board, when the URL names one on the deficiencies tab; null
   * otherwise, so the page can fall back to the viewer's remembered choice.
   */
  deficiencyView: DeficiencyView | null
  /** Which Analytics sub-tab, resolved. Only meaningful when tab is capability-posture. */
  analyticsView: AnalyticsView
  /** The ISMS profile section the URL names, or null. Only on the isms tab. */
  ismsSection: IsmsSectionParam | null
  /** The security objective to focus in the register, or null. Only on the isms tab. */
  ismsObjective: string | null
  /** The objective whose metric detail is open, or null. Only on the Analytics tab's ISMS metrics. */
  ismsMetric: string | null
  /** The ISMS metrics dashboard filters. Only on the Analytics tab's ISMS metrics; blank elsewhere. */
  ismsFilters: IsmsMetricFilters
}

function params(search: string): URLSearchParams {
  // `URLSearchParams` does not throw on malformed input — it drops what it
  // cannot parse — so a hand-mangled address bar degrades to "no parameters"
  // rather than a white screen.
  return new URLSearchParams(search)
}

/** What the query string asks for, with every unknown value resolved away. */
export function readAppLocation(search: string): AppLocation {
  const p = params(search)

  const requestedTab = p.get(PARAM_TAB)
  const tab = SYNCED_TABS.find(t => t === requestedTab) ?? null

  // `item` is the literal param name shared by both evidence and library, but
  // it is tab-scoped: we read it as an evidence item only when the tab is
  // evidence (or when evidence is inferred from the view), and as a library
  // item only when the tab is library.
  const rawItem = p.get(PARAM_EVIDENCE_ITEM)?.trim() || null

  const requestedView = p.get(PARAM_EVIDENCE_VIEW)
  const namedView = EVIDENCE_VIEWS.find(v => v === requestedView)
  // An item with no view still means "show me this item", and the item only
  // exists on the workspace sub-screen. Honouring the item while landing on
  // the dashboard would be the worst outcome: a link that looks like it worked.
  const evidenceView = namedView ?? (rawItem && tab === 'evidence' ? 'workspace' : DEFAULT_EVIDENCE_VIEW)

  // evidence item: only meaningful when on the evidence tab
  const evidenceItem = tab === 'evidence' ? rawItem : null

  // library item: only meaningful when on the library tab
  const libraryItem = tab === 'library' ? rawItem : null
  const requestedLibraryMode = p.get(PARAM_LIBRARY_MODE)
  const libraryMode = LIBRARY_MODES.find(mode => mode === requestedLibraryMode) ?? DEFAULT_LIBRARY_MODE
  const requestedLibraryView = tab === 'library' ? p.get(PARAM_LIBRARY_VIEW) : null
  const libraryView = LIBRARY_VIEWS.find(view => view === requestedLibraryView) ?? DEFAULT_LIBRARY_VIEW
  // A saved view is named by its id or by a starter key (`starter:all`).
  // Anything else in the address is ignored, never passed on.
  const requestedSavedView = tab === 'library' && libraryView === 'canvas'
    ? (p.get(PARAM_LIBRARY_SAVED_VIEW)?.trim() ?? '')
    : ''
  const librarySavedView = /^[A-Za-z0-9:_-]{1,64}$/.test(requestedSavedView) ? requestedSavedView : null

  // detail params — each scoped to its own tab and its own param name
  const riskItem = tab === 'risk-register' ? (p.get(PARAM_RISK_ITEM)?.trim() || null) : null
  const vendorItem = tab === 'vendors' ? (p.get(PARAM_VENDOR_ITEM)?.trim() || null) : null
  const systemItem = tab === 'systems' ? (p.get(PARAM_SYSTEM_ITEM)?.trim() || null) : null
  const taskItem = tab === 'tasks' ? (p.get(PARAM_TASK_ITEM)?.trim() || null) : null
  const taskList = tab === 'tasks' ? readTaskListState(p) : DEFAULT_TASK_LIST_STATE
  const capabilityTestItem =
    tab === 'capability-tests' ? (p.get(PARAM_CAPABILITY_TEST_ITEM)?.trim() || null) : null
  const deficiencyItem = tab === 'deficiencies' ? (p.get(PARAM_DEFICIENCY_ITEM)?.trim() || null) : null
  // `full` alone opens nothing: it says how an open record is shown.
  const detailFull = Boolean(taskItem || capabilityTestItem || deficiencyItem) && p.get(PARAM_DETAIL_FULL) === '1'
  const requestedDeficiencyView = tab === 'deficiencies' ? p.get(PARAM_DEFICIENCY_VIEW) : null
  const deficiencyView = DEFICIENCY_VIEWS.find(v => v === requestedDeficiencyView) ?? null
  const requestedAnalyticsView = tab === 'capability-posture' ? p.get(PARAM_ANALYTICS_VIEW) : null
  const analyticsView = ANALYTICS_VIEWS.find(v => v === requestedAnalyticsView) ?? DEFAULT_ANALYTICS_VIEW
  const requestedSection = tab === 'isms' ? p.get(PARAM_ISMS_SECTION) : null
  const namedSection = ISMS_SECTIONS.find(s => s === requestedSection) ?? null
  const rawObjective = tab === 'isms' ? (p.get(PARAM_ISMS_OBJECTIVE)?.trim() || null) : null
  // An objective with no section still means "show me this objective", as an
  // evidence item with no view means the workspace.
  const ismsSection = namedSection ?? (rawObjective ? 'objectives' : null)
  const ismsObjective = ismsSection === 'objectives' ? rawObjective : null
  const onIsmsMetrics = tab === 'capability-posture' && analyticsView === 'isms-metrics'
  const ismsMetric = onIsmsMetrics ? asObjectiveId(p.get(PARAM_ISMS_METRIC)) : null
  const filter = (key: string) => (onIsmsMetrics ? p.get(key)?.trim() ?? '' : '')
  const ismsFilters: IsmsMetricFilters = {
    team: filter(PARAM_ISMS_FILTER_TEAM),
    clause: filter(PARAM_ISMS_FILTER_CLAUSE),
    status: filter(PARAM_ISMS_FILTER_STATUS),
  }

  return {
    tab,
    evidenceView,
    evidenceItem,
    libraryItem,
    libraryMode,
    libraryView,
    librarySavedView,
    riskItem,
    vendorItem,
    systemItem,
    taskItem,
    taskList,
    capabilityTestItem,
    deficiencyItem,
    detailFull,
    deficiencyView,
    analyticsView,
    ismsSection,
    ismsObjective,
    ismsMetric,
    ismsFilters,
  }
}

/**
 * The search string with `tab` set, leaving every unrelated parameter alone.
 *
 * Setting a tab is also leaving whichever tab the URL named, so that tab's own
 * parameters go with it. Without that, walking evidence → scoping → evidence
 * carries `item` across the middle screen and reopens a stale selection on
 * arrival — invisible while only two tabs were synced, routine once every
 * destination is (#810).
 */
export function withTab(search: string, tab: SyncedTab): string {
  const p = params(withoutTab(search))
  p.set(PARAM_TAB, tab)
  return p.toString()
}

/**
 * The search string with `tab` and everything that tab owned removed.
 *
 * Called when leaving a synced tab. Unrelated parameters — `invite_type`, an
 * invite token — survive: they describe the session, not the screen.
 */
export function withoutTab(search: string): string {
  const p = params(search)
  const leaving = SYNCED_TABS.find(t => t === p.get(PARAM_TAB))
  p.delete(PARAM_TAB)
  for (const owned of (leaving && TAB_OWNED_PARAMS[leaving]) || []) {
    p.delete(owned)
  }
  return p.toString()
}

/**
 * The search string that should be showing while `tab` is the active screen,
 * or `null` when the address bar already says the right thing.
 *
 * `null` is not a detail: three other components own parameters on this same
 * URL — `DocumentsPage` has `doc`/`mode`, `EvidenceWorkspace` has `view`,
 * `EvidenceReview` has `item` — and a writer that rewrote the query string on
 * every render would race all three. This says "nothing to do" whenever the
 * URL and the active tab already agree, which is every render but the one
 * immediately after a navigation.
 */
export function searchForTab(search: string, tab: AppTab): string | null {
  const synced = SYNCED_TABS.find(t => t === tab)
  if (synced) {
    return readAppLocation(search).tab === synced ? null : withTab(search, synced)
  }
  // The landing screen is the bare path, so arriving there means taking the
  // previous screen's `tab` — and everything that tab owned — off the URL.
  return params(search).has(PARAM_TAB) ? withoutTab(search) : null
}

/** The search string with the evidence sub-screen named. */
export function withEvidenceView(search: string, view: EvidenceView): string {
  const p = params(search)
  p.set(PARAM_EVIDENCE_VIEW, view)
  // Leaving the workspace takes its selection with it — the dashboard has no
  // selected item, and a stale one would reappear on the next reload.
  if (view !== 'workspace') p.delete(PARAM_EVIDENCE_ITEM)
  return p.toString()
}

/** The search string with the selected evidence item named, or cleared. */
export function withEvidenceItem(search: string, item: string | null): string {
  const p = params(search)
  if (item) p.set(PARAM_EVIDENCE_ITEM, item)
  else p.delete(PARAM_EVIDENCE_ITEM)
  return p.toString()
}

/** A full deep link to one evidence item, for handing to `history`. */
export function evidenceItemSearch(search: string, item: string): string {
  return withEvidenceItem(
    withEvidenceView(withTab(search, 'evidence'), 'workspace'),
    item,
  )
}

/** A full deep link to one generated document, open in the reader. */
export function documentReaderSearch(search: string, documentId: string): string {
  const p = params(withTab(search, 'documents'))
  p.set('doc', documentId)
  p.set('mode', 'reader')
  return p.toString()
}

/**
 * The search string with the selected library control named, or cleared.
 *
 * Sets `item` while ensuring `tab=library` (switching tabs also clears any
 * outgoing tab's owned params, so an evidence `item` present in the URL is
 * removed automatically via `withTab`). When `itemId` is null the `item`
 * param is removed, leaving the library list view.
 */
export function withLibraryItem(search: string, itemId: string | null): string {
  // First land on the library tab (which clears any outgoing tab's params,
  // including another tab's `item`), then set/clear the library's own item.
  const onLibrary = readAppLocation(search).tab === 'library'
  const p = params(onLibrary ? search : withTab(search, 'library'))
  if (itemId) p.set(PARAM_LIBRARY_ITEM, itemId)
  else p.delete(PARAM_LIBRARY_ITEM)
  return p.toString()
}

/**
 * A full deep link to one control, for handing to `history` or an `href`.
 *
 * Mode defaults to `in-scope`, as the dashboard and risk links have always
 * used; a caller that knows the control is outside scope passes
 * `full-library` so the link lands without implying it is scoped.
 */
export function controlItemSearch(
  search: string,
  scfId: string,
  mode: LibraryMode = DEFAULT_LIBRARY_MODE,
): string {
  return withLibraryItem(withLibraryMode(search, mode), scfId)
}

/** Change Control Library mode without losing unrelated URL state. */
export function withLibraryMode(search: string, mode: LibraryMode): string {
  const onLibrary = readAppLocation(search).tab === 'library'
  const p = params(onLibrary ? search : withTab(search, 'library'))
  p.set(PARAM_LIBRARY_MODE, mode)
  p.delete(PARAM_LIBRARY_ITEM)
  return p.toString()
}

/**
 * Switch the Control Library between the list and the canvas.
 *
 * The list is the default and is written as the absence of `view`, so every
 * library link made before the canvas existed still means what it meant.
 * Leaving the canvas drops the open canvas view with it.
 */
export function withLibraryView(search: string, view: LibraryView): string {
  const onLibrary = readAppLocation(search).tab === 'library'
  const p = params(onLibrary ? search : withTab(search, 'library'))
  if (view === DEFAULT_LIBRARY_VIEW) {
    p.delete(PARAM_LIBRARY_VIEW)
    p.delete(PARAM_LIBRARY_SAVED_VIEW)
  } else {
    p.set(PARAM_LIBRARY_VIEW, view)
  }
  return p.toString()
}

/** Name the canvas view that is open (a starter key or a saved view's id), or clear it. */
export function withLibrarySavedView(search: string, viewId: string | null): string {
  const p = params(withLibraryView(search, 'canvas'))
  if (viewId) p.set(PARAM_LIBRARY_SAVED_VIEW, viewId)
  else p.delete(PARAM_LIBRARY_SAVED_VIEW)
  return p.toString()
}

/**
 * The search string with the selected risk item named, or cleared.
 *
 * Sets `risk` while ensuring `tab=risk-register` (switching tabs also clears
 * any outgoing tab's owned params). When `itemId` is null the `risk` param is
 * removed, leaving the risk register list view.
 */
export function withRiskItem(search: string, itemId: string | null): string {
  const p = params(withTab(search, 'risk-register'))
  if (itemId) p.set(PARAM_RISK_ITEM, itemId)
  else p.delete(PARAM_RISK_ITEM)
  return p.toString()
}

/**
 * The search string with the selected vendor named, or cleared.
 *
 * Sets `vendor` while ensuring `tab=vendors`. When `itemId` is null the
 * `vendor` param is removed, leaving the vendor list view.
 */
export function withVendorItem(search: string, itemId: string | null): string {
  const p = params(withTab(search, 'vendors'))
  if (itemId) p.set(PARAM_VENDOR_ITEM, itemId)
  else p.delete(PARAM_VENDOR_ITEM)
  return p.toString()
}

/**
 * The search string with the selected system named, or cleared.
 *
 * Sets `system` while ensuring `tab=systems`. When `itemId` is null the
 * `system` param is removed, leaving the systems list view.
 */
export function withSystemItem(search: string, itemId: string | null): string {
  const p = params(withTab(search, 'systems'))
  if (itemId) p.set(PARAM_SYSTEM_ITEM, itemId)
  else p.delete(PARAM_SYSTEM_ITEM)
  return p.toString()
}

/**
 * The search string with the selected task named, or cleared.
 *
 * Sets `task` while ensuring `tab=tasks`. When `itemId` is null the `task`
 * param is removed, leaving the task list view.
 */
export function withTaskItem(search: string, itemId: string | null): string {
  // Already on the tasks tab: the list's scope, filters, sort and search stay in the URL while a
  // task is open, so closing it (or reloading on it and going back) returns to the same list.
  // `withTab` is for arriving from another tab, and it drops what that tab owned.
  const onTasks = readAppLocation(search).tab === 'tasks'
  const p = params(onTasks ? search : withTab(search, 'tasks'))
  if (itemId) p.set(PARAM_TASK_ITEM, itemId)
  else {
    p.delete(PARAM_TASK_ITEM)
    p.delete(PARAM_DETAIL_FULL)
  }
  return p.toString()
}

/**
 * The search string with the open record shown as a full page (`full=1`) or in the
 * slide-over (no `full`). Writes only `full`: the record and its tab are the caller's.
 */
export function withDetailFull(search: string, full: boolean): string {
  const p = params(search)
  if (full) p.set(PARAM_DETAIL_FULL, '1')
  else p.delete(PARAM_DETAIL_FULL)
  return p.toString()
}

/**
 * The search string with the Task Management list state written. A value at its default leaves
 * the URL, so a bare `?tab=tasks` stays the address of the default list.
 */
export function withTaskList(search: string, state: TaskListState): string {
  const onTasks = readAppLocation(search).tab === 'tasks'
  const p = params(onTasks ? search : withTab(search, 'tasks'))
  const values: Record<string, string> = {
    [PARAM_TASK_VIEW]: state.view === DEFAULT_TASK_LIST_STATE.view ? '' : state.view,
    [PARAM_TASK_SCOPE]: state.scope === DEFAULT_TASK_LIST_STATE.scope ? '' : state.scope,
    [PARAM_TASK_STATUS]: state.status === 'all' ? '' : state.status,
    [PARAM_TASK_TYPE]: state.type === 'all' ? '' : state.type,
    [PARAM_TASK_TEAM]: state.team === 'all' ? '' : state.team,
    [PARAM_TASK_SORT]: state.sort ?? '',
    [PARAM_TASK_SORT_DIR]: state.sort && state.dir === 'desc' ? 'desc' : '',
    [PARAM_TASK_SEARCH]: state.search.trim() ? state.search : '',
  }
  for (const key of TASK_LIST_PARAMS) {
    if (values[key]) p.set(key, values[key])
    else p.delete(key)
  }
  return p.toString()
}

/**
 * The search string with the capability test to open named, or cleared.
 *
 * Sets `test` while ensuring `tab=capability-tests`; already there, `full` stays, so stepping
 * through the tests on their full page keeps it. When `itemId` is null the `test` param is
 * removed, and `full` with it, leaving the list as it was.
 */
export function withCapabilityTestItem(search: string, itemId: string | null): string {
  const onTests = readAppLocation(search).tab === 'capability-tests'
  const p = params(onTests ? search : withTab(search, 'capability-tests'))
  if (itemId) p.set(PARAM_CAPABILITY_TEST_ITEM, itemId)
  else {
    p.delete(PARAM_CAPABILITY_TEST_ITEM)
    p.delete(PARAM_DETAIL_FULL)
  }
  return p.toString()
}

/**
 * The search string with one deficiency open, or none.
 *
 * Ensures `tab=deficiencies`; already there, the list or board view stays, so closing the
 * deficiency returns to the same view. Clearing it also drops `full`.
 */
export function withDeficiencyItem(search: string, itemId: string | null): string {
  const onDeficiencies = readAppLocation(search).tab === 'deficiencies'
  const p = params(onDeficiencies ? search : withTab(search, 'deficiencies'))
  if (itemId) p.set(PARAM_DEFICIENCY_ITEM, itemId)
  else {
    p.delete(PARAM_DEFICIENCY_ITEM)
    p.delete(PARAM_DETAIL_FULL)
  }
  return p.toString()
}

/**
 * The search string with the deficiencies view named.
 *
 * Ensures `tab=deficiencies` first, which takes any other tab's own `view`
 * (the evidence workspace's) off with it.
 */
export function withDeficiencyView(search: string, view: DeficiencyView): string {
  const onDeficiencies = readAppLocation(search).tab === 'deficiencies'
  const p = params(onDeficiencies ? search : withTab(search, 'deficiencies'))
  p.set(PARAM_DEFICIENCY_VIEW, view)
  return p.toString()
}

/**
 * `?a=b`, or `''` when there is nothing to ask for.
 *
 * Kept here so no caller has to remember that a bare `?` is a URL change the
 * history API will happily record.
 */
export function toSearchString(search: string): string {
  return search ? `?${search}` : ''
}

// ---- The only functions here that touch the browser ----
//
// Everything above is pure so it can be tested without a DOM. These exist so
// no caller has to reassemble `pathname + search` by hand — get that wrong
// once and every navigation silently drops the path.

function href(search: string): string {
  return `${window.location.pathname}${toSearchString(search)}`
}

/** The screen the address bar is currently asking for. */
export function readTabFromUrl(): AppTab {
  return readAppLocation(window.location.search).tab ?? DEFAULT_TAB
}

/** Same page, new query string, no new history entry. */
export function replaceSearch(search: string): void {
  window.history.replaceState(window.history.state, '', href(search))
}

/**
 * The history-state key that marks an entry made by opening a record over its list
 * (`pushDetailSearch`). Replacing the entry (the pager, ⤢) keeps it; any other push drops it.
 */
const DETAIL_OPENED_KEY = 'scfDetailOpened'

function stateWithout(key: string): unknown {
  const state = window.history.state
  if (!state || typeof state !== 'object' || !(key in state)) return state
  const { [key]: _gone, ...rest } = state as Record<string, unknown>
  return rest
}

/** Same page, new query string, and an entry for Back to return to. */
export function pushSearch(search: string): void {
  window.history.pushState(stateWithout(DETAIL_OPENED_KEY), '', href(search))
}

/**
 * Open a record over its list: a new entry, marked, so closing it can go Back to the list
 * entry instead of stacking a second copy of it (`detailOpenedByPush`).
 */
export function pushDetailSearch(search: string): void {
  const state = stateWithout(DETAIL_OPENED_KEY)
  const base = state && typeof state === 'object' ? state as Record<string, unknown> : {}
  window.history.pushState({ ...base, [DETAIL_OPENED_KEY]: true }, '', href(search))
}

/**
 * Whether the current entry was made by `pushDetailSearch`: Back from it is the list the
 * record was opened from. False for a record reached by a link, a reload of a link, or Back.
 */
export function detailOpenedByPush(): boolean {
  const state = window.history.state
  return !!state && typeof state === 'object' && (state as Record<string, unknown>)[DETAIL_OPENED_KEY] === true
}

/**
 * Go to `search` in place, as a link click would, and tell every URL reader.
 *
 * App, EvidenceWorkspace, EvidenceReview and DocumentsPage each resync their
 * slice of state from the address bar on `popstate` — the path Back already
 * takes. Dispatching it after the push lets a component with no navigation
 * callback (a table cell, a badge) link anywhere without prop-drilling App's
 * handlers into it.
 */
export function navigateToSearch(search: string, opts: { detail?: boolean } = {}): void {
  // A record that opens in a slide-over is marked, so closing it goes Back to where the link was.
  if (opts.detail) pushDetailSearch(search)
  else pushSearch(search)
  window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }))
}

/**
 * The search string with the Analytics sub-tab named. Ensures
 * `tab=capability-posture` first, which takes any other tab's own `view` off.
 */
export function withAnalyticsView(search: string, view: AnalyticsView): string {
  const onTab = readAppLocation(search).tab === 'capability-posture'
  const p = params(onTab ? search : withTab(search, 'capability-posture'))
  p.set(PARAM_ANALYTICS_VIEW, view)
  // Naming a view is arriving on its list: an open metric closes. The filters
  // belong to ISMS metrics, so they stay for it and leave with it.
  p.delete(PARAM_ISMS_METRIC)
  if (view !== 'isms-metrics') for (const key of ISMS_FILTER_PARAMS) p.delete(key)
  return p.toString()
}

/** The search string with one objective's metric detail open, or the dashboard when null. */
export function withIsmsMetric(search: string, objectiveId: string | null): string {
  const p = params(withAnalyticsView(search, 'isms-metrics'))
  if (objectiveId) p.set(PARAM_ISMS_METRIC, objectiveId)
  return p.toString()
}

/** The search string with the ISMS metrics filters written; a blank filter leaves the URL. */
export function withIsmsFilters(search: string, filters: IsmsMetricFilters): string {
  const onDashboard = readAppLocation(search).tab === 'capability-posture'
  const p = params(onDashboard ? search : withAnalyticsView(search, 'isms-metrics'))
  const values: Record<string, string> = {
    [PARAM_ISMS_FILTER_TEAM]: filters.team,
    [PARAM_ISMS_FILTER_CLAUSE]: filters.clause,
    [PARAM_ISMS_FILTER_STATUS]: filters.status,
  }
  for (const key of ISMS_FILTER_PARAMS) {
    if (values[key]) p.set(key, values[key])
    else p.delete(key)
  }
  return p.toString()
}

/** The search string with the ISMS profile section named; leaving Objectives drops `objective`. */
export function withIsmsSection(search: string, section: IsmsSectionParam): string {
  const onTab = readAppLocation(search).tab === 'isms'
  const p = params(onTab ? search : withTab(search, 'isms'))
  p.set(PARAM_ISMS_SECTION, section)
  if (section !== 'objectives') p.delete(PARAM_ISMS_OBJECTIVE)
  return p.toString()
}

/** The search string on the objectives register, with one objective focused or none. */
export function withIsmsObjective(search: string, objectiveId: string | null): string {
  const p = params(withIsmsSection(search, 'objectives'))
  if (objectiveId) p.set(PARAM_ISMS_OBJECTIVE, objectiveId)
  else p.delete(PARAM_ISMS_OBJECTIVE)
  return p.toString()
}
