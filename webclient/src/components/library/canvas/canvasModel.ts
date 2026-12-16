// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Control Library canvas, as data: the row model, what each filter means,
 * the facet counts, grouping, sorting, the columns, the starter views, CSV
 * export, and the shape a view is stored in.
 *
 * Pure: no React, no fetching. The hook joins the catalogue (already in the
 * browser) with the organisation's side and hands the result to `buildModel`
 * once; everything else here runs on that model as filters change.
 *
 * Filter semantics, carried from the approved mock-up:
 *   - "Accountable team" applies to the row itself (the control, or the
 *     evidence item).
 *   - Control facets narrow controls. An evidence row stays while at least one
 *     control that asks for it passes them; those controls are its `cs`.
 *   - With control rows, an evidence facet (Collected from, Evidence
 *     freshness) keeps a control while at least one of its evidence items
 *     matches.
 *   - Each facet's counts are worked out with that facet's own ticks ignored,
 *     so a ticked value never hides its neighbours.
 */
import type { EnrichedControl, ERLFile, FrameworkNameMap } from '../../../types'
import type {
  EvidenceHealthResponse,
  LibraryCanvasData,
  LibraryViewConfig,
  LibraryViewFilterKey,
} from '../../../data/apiClient'

export type RowsKind = LibraryViewConfig['rows']
export type CanvasMode = LibraryViewConfig['mode']
export type FilterKey = LibraryViewFilterKey
export type Filters = Partial<Record<FilterKey, string[]>>

/** Evidence freshness as `/evidence-health` reports it, plus "not tracked". */
export type FreshKey = 'red' | 'amber' | 'unknown' | 'green' | 'untracked'

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const PPTDF: { key: keyof NonNullable<EnrichedControl['pptdf_applicability']>; label: string }[] = [
  { key: 'people', label: 'People' },
  { key: 'process', label: 'Process' },
  { key: 'technology', label: 'Technology' },
  { key: 'data', label: 'Data' },
  { key: 'facility', label: 'Facility' },
]
export const PPTDF_LABELS = PPTDF.map((p) => p.label)
export const CSF = ['Govern', 'Identify', 'Protect', 'Detect', 'Respond', 'Recover']
export const SCRM: { value: string; short: string; label: string }[] = [
  { value: '1', short: 'T1', label: 'Tier 1 · Strategic' },
  { value: '2', short: 'T2', label: 'Tier 2 · Operational' },
  { value: '3', short: 'T3', label: 'Tier 3 · Tactical' },
]
/** Implementation statuses in the mock-up's order: the ones needing attention first. */
export const IMPL = [
  'at_risk', 'not_started', 'in_progress', 'ready_for_review',
  'implemented', 'monitored', 'deferred', 'not_applicable',
]
/** The list's own wording (UnifiedLibraryList: Mandatory, Discretionary, Unclassified). */
export const BASIS: { value: string; label: string }[] = [
  { value: 'mcr', label: 'Mandatory (MCR)' },
  { value: 'dsr', label: 'Discretionary (DSR)' },
  { value: 'unclassified', label: 'Unclassified' },
]
/** The freshness words from `data/freshnessRule.ts`, in the mock-up's order. */
export const FRESH: { value: FreshKey; label: string }[] = [
  { value: 'red', label: 'Critical' },
  { value: 'amber', label: 'Stale' },
  { value: 'unknown', label: 'No Data' },
  { value: 'green', label: 'Fresh' },
  { value: 'untracked', label: 'Not tracked' },
]
export const FRESH_LABEL = new Map(FRESH.map((f) => [f.value, f.label]))

/** Framework mapping keys that are catalogue internals, not frameworks (as the list skips them). */
const INTERNAL_PREFIXES = [
  'risk_', 'threat_', 'scf_core_', 'control_threat_summary',
  'risk_threat_summary', 'minimum_security_requirements_mcr_dsr',
  'identify_', 'errata_',
]

/** snake_case to Title Case, as the list labels a status ('not_started' → 'Not Started'). */
export function label(value?: string | null): string {
  if (!value) return ''
  return value
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export const OWNER_MY = '@my'
export const OWNER_NONE = '@none'
/** The Collected from value for an evidence item with no system on record, tracked or not. */
export const SYSTEM_NONE = '@none'
export const SYSTEM_NONE_LABEL = 'No system recorded'
/** A Collected from filter value as a person reads it. */
export const systemLabel = (v: string): string => (v === SYSTEM_NONE ? SYSTEM_NONE_LABEL : v)

// ---------------------------------------------------------------------------
// Row model
// ---------------------------------------------------------------------------

export interface CanvasControl {
  id: string
  name: string
  /** The SCF control description, verbatim. */
  desc: string
  dom: string
  csf: string | null
  weight: number
  pptdf: string[]
  scrm: string[]
  ev: string[]
  fw: string[]
  inScope: boolean
  impl: string | null
  maturity: string | null
  basis: string
  material: boolean
  scopedId: string | null
  accountable: string | null
  teamIds: string[]
  /** Lower-cased id, name and description, for search. */
  hay: string
  /** Lower-cased id and name: an evidence row is also found by its controls. */
  hayShort: string
}

export interface CanvasEvidence {
  id: string
  area: string
  title: string
  /** The SCF evidence request text, verbatim. */
  desc: string
  dom: string
  controls: CanvasControl[]
  anyInScope: boolean
  trackingId: string | null
  freq: string | null
  system: string | null
  /** ISO date (YYYY-MM-DD) of the next collection, if one is set. */
  next: string | null
  accountable: string | null
  teamIds: string[]
  fresh: FreshKey
  hay: string
}

export interface CanvasModel {
  controls: CanvasControl[]
  controlById: Map<string, CanvasControl>
  /** Evidence requests asked for by at least one control. */
  evidence: CanvasEvidence[]
  evidenceById: Map<string, CanvasEvidence>
  domains: { code: string; name: string }[]
  domainName: Map<string, string>
  /** Archived teams are kept (rows may still name one) and marked in their name. */
  teams: { id: string; name: string; archived: boolean }[]
  teamName: Map<string, string>
  myTeamIds: Set<string>
  systems: string[]
  frameworks: { id: string; label: string }[]
  frameworkLabel: Map<string, string>
}

export interface BuildInput {
  controls: EnrichedControl[]
  erl?: ERLFile
  canvas?: LibraryCanvasData
  health?: EvidenceHealthResponse
  frameworkNames: FrameworkNameMap
}

function frameworkIds(control: EnrichedControl): string[] {
  const mappings = control.framework_mappings
  if (mappings) {
    const ids = new Set<string>()
    for (const key of Object.keys(mappings)) {
      if (INTERNAL_PREFIXES.some((prefix) => key.startsWith(prefix))) continue
      ids.add(key.endsWith('_ref') ? key.slice(0, -4) : key)
    }
    return [...ids]
  }
  return Object.keys(control.frameworksResolved ?? {})
}

export function buildModel({ controls, erl, canvas, health, frameworkNames }: BuildInput): CanvasModel {
  const orgControl = new Map((canvas?.controls ?? []).map((row) => [row.scf_id, row]))
  const domainName = new Map<string, string>()
  const frameworkCount = new Map<string, number>()

  // The catalogue the browser holds is wider than what the organisation's list
  // shows (the list leaves out controls the organisation's catalogue release does
  // not list). The canvas draws the listed ones only, so Full Library here and in
  // the List view count the same records.
  const listed = canvas ? controls.filter((control) => orgControl.has(control.scf_id)) : controls
  const ctls: CanvasControl[] = listed.map((control) => {
    const org = orgControl.get(control.scf_id)
    const dom = control.scf_id.split('-')[0]
    if (!domainName.has(dom)) domainName.set(dom, control.scf_domain ?? '')
    const pptdf = PPTDF.filter((p) => control.pptdf_applicability?.[p.key]).map((p) => p.label)
    const scrmFocus = control.scrm_focus
    const scrm = [
      scrmFocus?.tier1_strategic && '1',
      scrmFocus?.tier2_operational && '2',
      scrmFocus?.tier3_tactical && '3',
    ].filter((v): v is string => Boolean(v))
    const weight = control.control_weighting ?? 0
    const fw = frameworkIds(control)
    for (const id of fw) frameworkCount.set(id, (frameworkCount.get(id) ?? 0) + 1)
    const name = control.control_name ?? ''
    const desc = control.control_description ?? ''
    return {
      id: control.scf_id,
      name,
      desc,
      dom,
      csf: control.nist_csf_function ?? null,
      weight,
      pptdf,
      scrm,
      ev: control.evidence_requests ?? [],
      fw,
      inScope: Boolean(org?.selected),
      impl: org?.implementation_status ?? null,
      maturity: org?.maturity_level ?? null,
      basis: org?.obligation_basis ?? 'unclassified',
      material: org ? org.material : weight >= 10,
      scopedId: org?.scoped_control_id ?? null,
      accountable: org?.accountable_team_id ?? null,
      teamIds: org?.team_ids ?? [],
      hay: `${control.scf_id} ${name} ${desc}`.toLowerCase(),
      hayShort: `${control.scf_id} ${name}`.toLowerCase(),
    }
  })
  const controlById = new Map(ctls.map((c) => [c.id, c]))

  const tracking = new Map<string, LibraryCanvasData['evidence'][number]>()
  for (const row of canvas?.evidence ?? []) {
    const seen = tracking.get(row.evidence_id)
    if (!seen || (!seen.is_tracked && row.is_tracked)) tracking.set(row.evidence_id, row)
  }
  const healthById = new Map((health?.items ?? []).map((item) => [item.evidence_id, item.status]))

  const askedBy = new Map<string, CanvasControl[]>()
  for (const c of ctls) {
    for (const id of c.ev) {
      const list = askedBy.get(id)
      if (list) list.push(c)
      else askedBy.set(id, [c])
    }
  }

  const evidence: CanvasEvidence[] = []
  for (const [id, cs] of askedBy) {
    const entry = erl?.[id]
    const track = tracking.get(id)
    const status = track?.is_tracked ? healthById.get(id) : undefined
    const title = entry?.artifact_title ?? entry?.evidence_title ?? id
    const desc = entry?.artifact_description ?? ''
    evidence.push({
      id,
      area: entry?.area_of_focus ?? entry?.evidence_domain ?? '',
      title,
      desc,
      dom: (id.split('-')[1] ?? '').replace(/[^A-Z]/g, ''),
      controls: cs,
      anyInScope: cs.some((c) => c.inScope),
      trackingId: track?.tracking_id ?? null,
      freq: track?.frequency ?? null,
      system: track?.system_name ?? null,
      next: track?.next_collection_date ?? null,
      accountable: track?.accountable_team_id ?? null,
      teamIds: track?.team_ids ?? [],
      fresh: status ?? 'untracked',
      hay: `${id} ${title} ${desc}`.toLowerCase(),
    })
  }
  evidence.sort((a, b) => natural(a.id, b.id))

  const teams = (canvas?.teams ?? [])
    .map((t) => {
      const archived = t.is_active === false
      return { id: t.id, name: archived ? `${t.name} (archived)` : t.name, archived }
    })
    .sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name))
  const systems = [...new Set(evidence.map((e) => e.system).filter((s): s is string => Boolean(s)))]
    .sort((a, b) => a.localeCompare(b))
  const frameworkLabel = new Map<string, string>()
  for (const id of frameworkCount.keys()) frameworkLabel.set(id, frameworkNames[id] ?? id)
  const frameworks = [...frameworkCount.keys()]
    .map((id) => ({ id, label: frameworkLabel.get(id) ?? id }))
    .sort((a, b) => a.label.localeCompare(b.label))
  const domains = [...domainName.entries()]
    .map(([code, name]) => ({ code, name }))
    .sort((a, b) => a.code.localeCompare(b.code))

  return {
    controls: ctls,
    controlById,
    evidence,
    evidenceById: new Map(evidence.map((e) => [e.id, e])),
    domains,
    domainName,
    teams,
    teamName: new Map(teams.map((t) => [t.id, t.name])),
    myTeamIds: new Set(canvas?.my_team_ids ?? []),
    systems,
    frameworks,
    frameworkLabel,
  }
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

export type CanvasRow =
  | { kind: 'c'; key: string; c: CanvasControl }
  | { kind: 'e'; key: string; e: CanvasEvidence; cs: CanvasControl[] }

export interface CanvasQuery {
  rows: RowsKind
  mode: CanvasMode
  filters: Filters
  weightMin: number
  materialOnly: boolean
  search: string
}

export function queryOf(config: LibraryViewConfig, search = config.search): CanvasQuery {
  return {
    rows: config.rows,
    mode: config.mode,
    filters: config.filters,
    weightMin: config.weight_min,
    materialOnly: config.material_only,
    search,
  }
}

/** Filters that narrow the controls themselves. */
const CONTROL_KEYS: FilterKey[] = ['pptdf', 'csf', 'scrm', 'impl', 'domain', 'framework', 'basis']
/** Filters on an evidence item's own collection record. */
const EVIDENCE_KEYS: FilterKey[] = ['system', 'fresh']
/** The facets that show a count beside each value. */
export const COUNTED_KEYS: FilterKey[] = ['owner', ...CONTROL_KEYS, ...EVIDENCE_KEYS]

function sel(filters: Filters, key: FilterKey, except?: FilterKey): string[] {
  return key === except ? [] : filters[key] ?? []
}

export function controlValues(c: CanvasControl, key: FilterKey): string[] {
  switch (key) {
    case 'pptdf': return c.pptdf
    case 'csf': return c.csf ? [c.csf] : []
    case 'scrm': return c.scrm
    case 'impl': return c.impl ? [c.impl] : []
    case 'domain': return [c.dom]
    case 'framework': return c.fw
    case 'basis': return [c.basis]
    default: return []
  }
}

function ctlPass(c: CanvasControl, q: CanvasQuery, except?: FilterKey): boolean {
  if (q.mode === 'in-scope') {
    if (!c.inScope) return false
  } else {
    const scope = q.filters.scope?.[0]
    if (scope === 'in' && !c.inScope) return false
    if (scope === 'out' && c.inScope) return false
  }
  for (const key of CONTROL_KEYS) {
    const wanted = sel(q.filters, key, except)
    if (!wanted.length) continue
    const has = controlValues(c, key)
    if (!wanted.some((v) => has.includes(v))) return false
  }
  if (q.weightMin > 1 && c.weight < q.weightMin) return false
  if (q.materialOnly && !c.material) return false
  return true
}

function evidenceValue(e: CanvasEvidence, key: FilterKey): string | null {
  return key === 'system' ? e.system ?? SYSTEM_NONE : key === 'fresh' ? e.fresh : null
}

function evPass(e: CanvasEvidence, q: CanvasQuery, except?: FilterKey): boolean {
  for (const key of EVIDENCE_KEYS) {
    const wanted = sel(q.filters, key, except)
    if (!wanted.length) continue
    const value = evidenceValue(e, key)
    if (value === null || !wanted.includes(value)) return false
  }
  return true
}

interface Owned { teamIds: string[]; accountable: string | null }

function ownerPass(entity: Owned, inScope: boolean, wanted: string[], my: Set<string>): boolean {
  if (!wanted.length) return true
  return wanted.some((v) =>
    v === OWNER_MY ? entity.teamIds.some((t) => my.has(t))
      : v === OWNER_NONE ? inScope && !entity.accountable
        : entity.accountable === v)
}

function ownerValues(entity: Owned, inScope: boolean, my: Set<string>): string[] {
  // A named team is the accountable one, as the column and the grouping show it.
  // "My teams" is every team the person is on, as the list's own filter has it.
  const out = entity.accountable ? [entity.accountable] : []
  if (entity.teamIds.some((t) => my.has(t))) out.push(OWNER_MY)
  if (inScope && !entity.accountable) out.push(OWNER_NONE)
  return out
}

/** The rows a query keeps; with `except`, as if that facet had nothing ticked. */
export function filterRows(m: CanvasModel, q: CanvasQuery, except?: FilterKey): CanvasRow[] {
  const needle = q.search.trim().toLowerCase()
  const owner = sel(q.filters, 'owner', except)
  if (q.rows === 'controls') {
    const evFacet = EVIDENCE_KEYS.some((key) => sel(q.filters, key, except).length)
    const out: CanvasRow[] = []
    for (const c of m.controls) {
      if (!ctlPass(c, q, except)) continue
      if (!ownerPass(c, c.inScope, owner, m.myTeamIds)) continue
      if (evFacet && !c.ev.some((id) => {
        const e = m.evidenceById.get(id)
        return e ? evPass(e, q, except) : false
      })) continue
      if (needle && !c.hay.includes(needle)) continue
      out.push({ kind: 'c', key: c.id, c })
    }
    return out
  }
  const out: CanvasRow[] = []
  for (const e of m.evidence) {
    if (!ownerPass(e, e.anyInScope, owner, m.myTeamIds) || !evPass(e, q, except)) continue
    const cs = e.controls.filter((c) => ctlPass(c, q, except))
    if (!cs.length) continue
    if (needle && !e.hay.includes(needle) && !cs.some((c) => c.hayShort.includes(needle))) continue
    out.push({ kind: 'e', key: e.id, e, cs })
  }
  return out
}

/** The values one row carries for one facet, each once. */
function rowValues(m: CanvasModel, q: CanvasQuery, r: CanvasRow, key: FilterKey): Iterable<string> {
  if (key === 'owner') {
    return r.kind === 'c'
      ? ownerValues(r.c, r.c.inScope, m.myTeamIds)
      : ownerValues(r.e, r.e.anyInScope, m.myTeamIds)
  }
  if (EVIDENCE_KEYS.includes(key)) {
    if (r.kind === 'e') {
      const v = evidenceValue(r.e, key)
      return v === null ? [] : [v]
    }
    const out = new Set<string>()
    for (const id of r.c.ev) {
      const e = m.evidenceById.get(id)
      if (!e || !evPass(e, q, key)) continue
      const v = evidenceValue(e, key)
      if (v !== null) out.add(v)
    }
    return out
  }
  if (r.kind === 'c') return new Set(controlValues(r.c, key))
  const out = new Set<string>()
  for (const c of r.cs) for (const v of controlValues(c, key)) out.add(v)
  return out
}

export type FacetCounts = Partial<Record<FilterKey, Map<string, number>>>

/** Live counts for every counted facet, each with its own ticks set aside. */
export function facetCounts(m: CanvasModel, q: CanvasQuery): FacetCounts {
  const out: FacetCounts = {}
  for (const key of COUNTED_KEYS) {
    const tally = new Map<string, number>()
    for (const r of filterRows(m, q, key)) {
      for (const v of rowValues(m, q, r, key)) tally.set(v, (tally.get(v) ?? 0) + 1)
    }
    out[key] = tally
  }
  return out
}

/** The "of M" in "N of M": everything this mode could show with no filter at all. */
export function universeSize(m: CanvasModel, rows: RowsKind, mode: CanvasMode): number {
  if (mode === 'in-scope') {
    return rows === 'controls'
      ? m.controls.filter((c) => c.inScope).length
      : m.evidence.filter((e) => e.anyInScope).length
  }
  return rows === 'controls' ? m.controls.length : m.evidence.length
}

// ---------------------------------------------------------------------------
// Columns, grouping, sorting
// ---------------------------------------------------------------------------

export interface ColumnDef { key: string; label: string; fixed?: boolean; sortable?: boolean }

export const COLUMNS: Record<RowsKind, ColumnDef[]> = {
  controls: [
    { key: 'id', label: 'Control', fixed: true, sortable: true },
    { key: 'intent', label: 'Control intent' },
    { key: 'pptdf', label: 'Applicability', sortable: true },
    { key: 'csf', label: 'CSF function', sortable: true },
    { key: 'scrm', label: 'SCRM focus' },
    { key: 'weight', label: 'Weighting', sortable: true },
    { key: 'impl', label: 'Implementation', sortable: true },
    { key: 'team', label: 'Accountable team', sortable: true },
    { key: 'evidence', label: 'Evidence asked', sortable: true },
    { key: 'fw', label: 'Frameworks' },
    { key: 'scope', label: 'Scope' },
  ],
  evidence: [
    { key: 'id', label: 'Evidence item', fixed: true, sortable: true },
    { key: 'why', label: 'Why it is asked', sortable: true },
    { key: 'pptdf', label: 'Applicability', sortable: true },
    { key: 'csf', label: 'CSF function', sortable: true },
    { key: 'scrm', label: 'SCRM focus' },
    { key: 'team', label: 'Accountable team', sortable: true },
    { key: 'system', label: 'Collected from', sortable: true },
    { key: 'freq', label: 'Frequency', sortable: true },
    { key: 'due', label: 'Next due', sortable: true },
    { key: 'fresh', label: 'Freshness', sortable: true },
  ],
}

export function defaultColumns(rows: RowsKind): string[] {
  return COLUMNS[rows].slice(0, 8).map((c) => c.key)
}

/** Keep the known columns, in the table's own order, with the id column always first. */
export function cleanColumns(rows: RowsKind, columns: string[]): string[] {
  const wanted = new Set(columns)
  wanted.add('id')
  return COLUMNS[rows].filter((c) => wanted.has(c.key)).map((c) => c.key)
}

export const GROUP_LABELS: Record<string, string> = {
  none: 'None',
  impl: 'Implementation status',
  domain: 'Domain',
  team: 'Accountable team',
  pptdf: 'Applicability',
  csf: 'CSF function',
  scrm: 'SCRM focus',
  fresh: 'Freshness',
  system: 'Collected from',
}

export const GROUPS_FOR: Record<RowsKind, string[]> = {
  controls: ['domain', 'team', 'impl', 'pptdf', 'csf', 'scrm', 'none'],
  evidence: ['fresh', 'team', 'domain', 'system', 'pptdf', 'csf', 'scrm', 'none'],
}

const NO_VALUE = ''

function uniq(values: string[]): string[] {
  return [...new Set(values)]
}

function rowControls(r: CanvasRow): CanvasControl[] {
  return r.kind === 'c' ? [r.c] : r.cs
}

function groupKeys(r: CanvasRow, g: string): string[] {
  const cs = rowControls(r)
  switch (g) {
    // An evidence item sits under the domains of the controls that ask for it,
    // which is also what the Domain filter counts.
    case 'domain': return r.kind === 'c' ? [r.c.dom] : (cs.length ? uniq(cs.map((c) => c.dom)) : [NO_VALUE])
    case 'team': return [(r.kind === 'c' ? r.c.accountable : r.e.accountable) ?? OWNER_NONE]
    case 'pptdf': {
      const v = uniq(cs.flatMap((c) => c.pptdf))
      return v.length ? v : [NO_VALUE]
    }
    case 'csf': return uniq(cs.map((c) => c.csf ?? NO_VALUE))
    case 'scrm': {
      const v = uniq(cs.flatMap((c) => c.scrm))
      return v.length ? v : [NO_VALUE]
    }
    case 'impl': return uniq(cs.map((c) => (c.inScope ? c.impl ?? NO_VALUE : 'out')))
    case 'fresh': return r.kind === 'e' ? [r.e.fresh] : [NO_VALUE]
    case 'system': return r.kind === 'e' ? [r.e.system ?? SYSTEM_NONE] : [NO_VALUE]
    default: return [NO_VALUE]
  }
}

function groupRank(m: CanvasModel, g: string, k: string): number | string {
  switch (g) {
    case 'pptdf': return k === NO_VALUE ? 99 : PPTDF_LABELS.indexOf(k)
    case 'csf': return k === NO_VALUE ? 99 : CSF.indexOf(k)
    case 'scrm': return k === NO_VALUE ? 99 : Number(k)
    case 'impl': return k === 'out' ? 100 : k === NO_VALUE ? 99 : IMPL.indexOf(k)
    case 'fresh': return FRESH.findIndex((f) => f.value === k)
    case 'team':
      // A leading digit sets the tier: localeCompare puts punctuation before letters.
      return m.myTeamIds.has(k) ? `0${m.teamName.get(k) ?? ''}` : k === OWNER_NONE ? '2' : `1${m.teamName.get(k) ?? k}`
    case 'system': return k === SYSTEM_NONE || k === NO_VALUE ? '2' : `1${k}`
    default: return k
  }
}

export function groupLabel(m: CanvasModel, g: string, k: string): string {
  switch (g) {
    case 'domain': return k ? [k, m.domainName.get(k)].filter(Boolean).join(' · ') : 'No domain'
    case 'team':
      if (k === OWNER_NONE) return 'No accountable team'
      return m.myTeamIds.has(k) ? `${m.teamName.get(k) ?? k} (my team)` : m.teamName.get(k) ?? k
    case 'impl': return k === 'out' ? 'Not in scope' : k === NO_VALUE ? 'No implementation record' : label(k)
    case 'pptdf': return k || 'No applicability'
    case 'csf': return k || 'No CSF function'
    case 'scrm': return SCRM.find((t) => t.value === k)?.label ?? 'No SCRM focus'
    case 'fresh': return FRESH_LABEL.get(k as FreshKey) ?? k
    case 'system': return k && k !== SYSTEM_NONE ? k : SYSTEM_NONE_LABEL
    default: return k
  }
}

const collator = new Intl.Collator(undefined, { numeric: true })

export function natural(a: string, b: string): number {
  return collator.compare(a, b)
}

type Sorter = (a: CanvasRow, b: CanvasRow, m: CanvasModel) => number
const first = (r: CanvasRow): CanvasControl => (r.kind === 'c' ? r.c : r.cs[0])
const team = (r: CanvasRow, m: CanvasModel): string | undefined => {
  const id = r.kind === 'c' ? r.c.accountable : r.e.accountable
  return id ? m.teamName.get(id) : undefined
}
/** Text order with empty values after every filled one, whatever the collation does with punctuation. */
const text = (a: string | null | undefined, b: string | null | undefined): number =>
  a && b ? a.localeCompare(b) : a ? -1 : b ? 1 : 0
const evidenceOf = (r: CanvasRow): CanvasEvidence | null => (r.kind === 'e' ? r.e : null)
const FAR = '9999-12-31'

export const SORTS: Record<string, Sorter> = {
  id: (a, b) => natural(a.key, b.key),
  weight: (a, b) => first(a).weight - first(b).weight,
  team: (a, b, m) => text(team(a, m), team(b, m)),
  pptdf: (a, b) => PPTDF_LABELS.indexOf(first(a).pptdf[0] ?? '') - PPTDF_LABELS.indexOf(first(b).pptdf[0] ?? ''),
  csf: (a, b) => CSF.indexOf(first(a).csf ?? '') - CSF.indexOf(first(b).csf ?? ''),
  evidence: (a, b) => first(a).ev.length - first(b).ev.length,
  impl: (a, b) => {
    const rank = (c: CanvasControl) => (c.impl ? IMPL.indexOf(c.impl) : 99)
    return rank(first(a)) - rank(first(b))
  },
  due: (a, b) => (evidenceOf(a)?.next ?? FAR).localeCompare(evidenceOf(b)?.next ?? FAR),
  fresh: (a, b) => {
    const rank = (r: CanvasRow) => FRESH.findIndex((f) => f.value === evidenceOf(r)?.fresh)
    return rank(a) - rank(b)
  },
  system: (a, b) => text(evidenceOf(a)?.system, evidenceOf(b)?.system),
  freq: (a, b) => text(evidenceOf(a)?.freq, evidenceOf(b)?.freq),
  why: (a, b) => (b.kind === 'e' ? b.cs.length : 0) - (a.kind === 'e' ? a.cs.length : 0),
}

export interface CanvasGroup {
  id: string
  label: string
  count: number
  /** Evidence rows only, grouped by something other than freshness: how many are critical. */
  critical: number
  rows: CanvasRow[]
  collapsed: boolean
}

export interface CanvasLayout {
  groups: CanvasGroup[]
  /** The rows drawn, in order: what the detail sheet steps through. */
  visible: CanvasRow[]
  /** Rows across all groups (a row in two groups counts twice). */
  total: number
  /** More rows exist than are drawn, because of the cap. */
  more: number
}

export const ROW_CAP = 120

/** Sort, group and cap the rows, as the table draws them. */
export function layoutRows(
  m: CanvasModel,
  rows: CanvasRow[],
  config: LibraryViewConfig,
  collapsed: Set<string>,
  limit: number,
): CanvasLayout {
  const sortKey = config.sort?.key ?? 'id'
  const dir = config.sort?.dir === 'desc' ? -1 : 1
  const sorter = SORTS[sortKey] ?? SORTS.id
  const sorted = rows.slice().sort((a, b) => sorter(a, b, m) * dir || SORTS.id(a, b, m))
  const g = config.group_by && GROUPS_FOR[config.rows].includes(config.group_by) ? config.group_by : 'none'
  const byKey = new Map<string, CanvasRow[]>()
  for (const r of sorted) {
    for (const k of groupKeys(r, g)) {
      const list = byKey.get(k)
      if (list) list.push(r)
      else byKey.set(k, [r])
    }
  }
  const keys = [...byKey.keys()].sort((a, b) => {
    const ra = groupRank(m, g, a)
    const rb = groupRank(m, g, b)
    return typeof ra === 'number' && typeof rb === 'number' ? ra - rb : String(ra).localeCompare(String(rb))
  })
  const groups: CanvasGroup[] = []
  const visible: CanvasRow[] = []
  let total = 0
  let held = 0
  for (const k of keys) {
    const list = byKey.get(k) ?? []
    total += list.length
    const id = `${g}:${k}`
    const isCollapsed = g !== 'none' && collapsed.has(id)
    // Past the cap a group would be a heading with a count and nothing under
    // it: it is left for "Show more rows" to bring in, and counted in `more`.
    if (!isCollapsed && visible.length >= limit && list.length) {
      held += list.length
      continue
    }
    const drawn: CanvasRow[] = []
    if (!isCollapsed) {
      for (const r of list) {
        if (visible.length >= limit) break
        drawn.push(r)
        visible.push(r)
      }
    }
    groups.push({
      id,
      label: g === 'none' ? '' : groupLabel(m, g, k),
      count: list.length,
      critical: config.rows === 'evidence' && g !== 'fresh'
        ? list.filter((r) => r.kind === 'e' && r.e.fresh === 'red').length
        : 0,
      rows: drawn,
      collapsed: isCollapsed,
    })
  }
  const drawable = groups.reduce((n, grp) => n + (grp.collapsed ? 0 : grp.count), 0)
  return { groups, visible, total, more: Math.max(0, drawable - visible.length) + held }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export const STARTER_PREFIX = 'starter:'

export interface StarterView { key: string; name: string; config: LibraryViewConfig }

function starter(
  rows: RowsKind,
  group: string,
  filters: Filters,
  columns: string[],
): LibraryViewConfig {
  return {
    rows,
    mode: 'in-scope',
    filters,
    weight_min: 1,
    material_only: false,
    search: '',
    group_by: group,
    columns,
    sort: null,
  }
}

/** Built in, never stored. */
export const STARTER_VIEWS: StarterView[] = [
  {
    key: 'starter:team-evidence',
    name: 'My teams’ evidence',
    config: starter('evidence', 'fresh', { owner: [OWNER_MY] }, ['id', 'why', 'system', 'freq', 'due', 'fresh']),
  },
  {
    key: 'starter:team-tech',
    name: 'Technology controls my teams own',
    config: starter('controls', 'domain', { owner: [OWNER_MY], pptdf: ['Technology'] }, ['id', 'intent', 'csf', 'scrm', 'weight', 'impl', 'evidence']),
  },
  {
    key: 'starter:by-system',
    name: 'Evidence by collecting system',
    config: starter('evidence', 'system', { pptdf: ['Technology', 'Data'] }, ['id', 'why', 'pptdf', 'csf', 'scrm', 'team', 'due']),
  },
  {
    key: 'starter:supplier',
    name: 'Supplier risk: strategic controls',
    config: starter('controls', 'csf', { scrm: ['1'] }, ['id', 'intent', 'pptdf', 'scrm', 'weight', 'team']),
  },
  {
    key: 'starter:all',
    name: 'All in-scope controls',
    config: starter('controls', 'domain', {}, ['id', 'intent', 'pptdf', 'csf', 'scrm', 'weight', 'impl', 'team']),
  },
]

export function blankConfig(mode: CanvasMode): LibraryViewConfig {
  return { ...starter('controls', 'domain', {}, defaultColumns('controls')), mode }
}

const FILTER_KEYS: FilterKey[] = [
  'owner', 'pptdf', 'csf', 'scrm', 'impl', 'system', 'fresh', 'domain', 'framework', 'basis', 'scope',
]
export const MAX_FILTER_VALUES = 80
const MAX_VALUE_LENGTH = 160

/** A stored config made safe to read: unknown keys, columns and groups dropped, bounds kept. */
export function normalizeConfig(raw: LibraryViewConfig): LibraryViewConfig {
  const rows: RowsKind = raw.rows === 'evidence' ? 'evidence' : 'controls'
  const filters: Filters = {}
  for (const key of FILTER_KEYS) {
    const values = (raw.filters?.[key] ?? [])
      .filter((v) => typeof v === 'string' && v.length <= MAX_VALUE_LENGTH)
      .slice(0, MAX_FILTER_VALUES)
    if (values.length) filters[key] = [...new Set(values)]
  }
  const weight = Math.round(Number(raw.weight_min))
  return {
    rows,
    mode: raw.mode === 'full-library' ? 'full-library' : 'in-scope',
    filters,
    weight_min: weight >= 1 && weight <= 10 ? weight : 1,
    material_only: Boolean(raw.material_only),
    search: (raw.search ?? '').slice(0, 200),
    group_by: raw.group_by && GROUPS_FOR[rows].includes(raw.group_by) ? raw.group_by : GROUPS_FOR[rows][0],
    columns: cleanColumns(rows, raw.columns?.length ? raw.columns : defaultColumns(rows)),
    sort: raw.sort && SORTS[raw.sort.key] ? { key: raw.sort.key, dir: raw.sort.dir === 'desc' ? 'desc' : 'asc' } : null,
  }
}

function canonical(config: LibraryViewConfig): string {
  const filters: Filters = {}
  for (const key of FILTER_KEYS) {
    const values = config.filters[key]
    if (values?.length) filters[key] = [...values].sort()
  }
  return JSON.stringify({
    rows: config.rows,
    mode: config.mode,
    filters,
    weight_min: config.weight_min,
    material_only: config.material_only,
    search: config.search.trim(),
    group_by: config.group_by,
    columns: config.columns,
    sort: config.sort && (config.sort.key !== 'id' || config.sort.dir !== 'asc') ? config.sort : null,
  })
}

/** Whether two configs show the same thing (tick order and a default sort aside). */
export function sameConfig(a: LibraryViewConfig, b: LibraryViewConfig): boolean {
  return canonical(a) === canonical(b)
}

/** The config exactly as the server accepts it: only filters with values. */
export function toStoredConfig(config: LibraryViewConfig): LibraryViewConfig {
  const filters: Filters = {}
  for (const key of FILTER_KEYS) {
    const values = config.filters[key]
    if (values?.length) filters[key] = values.slice(0, MAX_FILTER_VALUES)
  }
  return {
    ...config,
    filters,
    search: config.search.trim().slice(0, 200),
    columns: config.columns.slice(0, 30),
  }
}

// ---------------------------------------------------------------------------
// Plain text of a cell (CSV, titles) and dates
// ---------------------------------------------------------------------------

export function parseDay(iso: string): Date {
  const [y, mo, d] = iso.slice(0, 10).split('-').map(Number)
  return new Date(Date.UTC(y, (mo || 1) - 1, d || 1))
}

export function todayUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()))
}

export function dayDiff(iso: string, today: Date): number {
  return Math.round((parseDay(iso).getTime() - today.getTime()) / 864e5)
}

export function formatDay(iso: string): string {
  return parseDay(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
}

export function scrmLabels(values: string[]): string[] {
  const out = SCRM.filter((t) => values.includes(t.value)).map((t) => t.label)
  return out.length ? out : ['No SCRM focus']
}

export function teamText(m: CanvasModel, accountable: string | null, inScope: boolean): string {
  if (accountable) return m.teamName.get(accountable) ?? 'Unknown team'
  return inScope ? 'No accountable team' : 'Not in scope'
}

function cellText(m: CanvasModel, r: CanvasRow, key: string): string[] {
  if (r.kind === 'c') {
    const c = r.c
    switch (key) {
      case 'id': return [c.id, c.name]
      case 'intent': return [c.desc]
      case 'pptdf': return [c.pptdf.join('; ')]
      case 'csf': return [c.csf ?? '']
      case 'scrm': return [scrmLabels(c.scrm).join('; ')]
      case 'weight': return [`${c.weight}${c.material ? ' (material)' : ''}`]
      case 'impl': return [c.inScope ? `${label(c.impl)}${c.maturity ? ` (maturity ${c.maturity})` : ''}` : 'Not in scope']
      case 'team': return [teamText(m, c.accountable, c.inScope)]
      case 'evidence': return [c.ev.join('; ')]
      case 'fw': return [c.fw.map((id) => m.frameworkLabel.get(id) ?? id).join('; ')]
      case 'scope': return [c.inScope ? 'In scope' : 'Out of scope']
      default: return ['']
    }
  }
  const { e, cs } = r
  switch (key) {
    case 'id': return [e.id, e.title, e.desc]
    case 'why': return [cs.map((c) => `${c.id} ${c.name}`).join('; ')]
    case 'pptdf': return [uniq(cs.flatMap((c) => c.pptdf)).join('; ')]
    case 'csf': return [uniq(cs.map((c) => c.csf ?? '')).filter(Boolean).join('; ')]
    case 'scrm': return [scrmLabels(uniq(cs.flatMap((c) => c.scrm))).join('; ')]
    case 'team': return [teamText(m, e.accountable, e.anyInScope)]
    case 'system': return [e.system ?? '']
    case 'freq': return [label(e.freq)]
    case 'due': return [e.next ?? '']
    case 'fresh': return [FRESH_LABEL.get(e.fresh) ?? '']
    default: return ['']
  }
}

/** A cell a spreadsheet will not run as a formula. */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return `"${safe.replace(/"/g, '""')}"`
}

/** The rows and columns on view, as CSV. The id column is split into id and name. */
export function toCsv(m: CanvasModel, rows: CanvasRow[], rowsKind: RowsKind, columns: string[]): string {
  const defs = COLUMNS[rowsKind].filter((c) => columns.includes(c.key))
  const head = defs.flatMap((c) => (c.key !== 'id' ? [c.label] : rowsKind === 'evidence' ? [c.label, 'Name', 'What to provide'] : [c.label, 'Name']))
  const lines = [head.map(csvCell).join(',')]
  for (const r of rows) lines.push(defs.flatMap((c) => cellText(m, r, c.key)).map(csvCell).join(','))
  return `${lines.join('\r\n')}\r\n`
}
