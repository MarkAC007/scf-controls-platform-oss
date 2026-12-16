// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The facet rail: each filter in plain words with the SCF term beside it, the
 * live count for every value, and a bar showing that count against the
 * facet's largest.
 */
import { useState, type CSSProperties, type ReactNode } from 'react'
import type { LibraryViewConfig } from '../../../data/apiClient'
import {
  BASIS,
  CSF,
  FRESH,
  IMPL,
  label,
  OWNER_MY,
  OWNER_NONE,
  PPTDF_LABELS,
  SCRM,
  SYSTEM_NONE,
  SYSTEM_NONE_LABEL,
  type CanvasModel,
  type FacetCounts,
  type FilterKey,
} from './canvasModel'

interface Option { value: string; label: string; sub?: string; n: number }

const TOP = 8

interface FacetProps {
  id: string
  title: string
  term?: string
  plain?: string
  options: Option[]
  selected: string[]
  onToggle: (value: string) => void
  children?: ReactNode
}

function Facet({ id, title, term, plain, options, selected, onToggle, children }: FacetProps) {
  const max = Math.max(1, ...options.map((o) => o.n))
  const headId = `canvas-facet-${id}`
  return (
    <div className="canvas-facet" role="group" aria-labelledby={headId}>
      <div className="canvas-facet-head">
        <span className="canvas-facet-label" id={headId}>{title}</span>
        {term && <span className="canvas-facet-term">{term}</span>}
      </div>
      {plain && <div className="canvas-facet-plain">{plain}</div>}
      {options.map((o) => {
        const checked = selected.includes(o.value)
        return (
          <label key={o.value} className={`canvas-opt${o.n === 0 && !checked ? ' zero' : ''}`}>
            <input type="checkbox" checked={checked} onChange={() => onToggle(o.value)} />
            <span className="canvas-opt-name">
              {o.label}
              {o.sub && <span className="canvas-opt-sub"> {o.sub}</span>}
            </span>
            <span className="canvas-opt-n">{o.n.toLocaleString()}</span>
            <span className="canvas-opt-bar" aria-hidden="true">
              <i style={{ '--canvas-bar': `${Math.round((o.n / max) * 100)}%` } as CSSProperties} />
            </span>
          </label>
        )
      })}
      {children}
    </div>
  )
}

/** Ticked values first, then the busiest, up to `TOP`. */
function topOptions(options: Option[], selected: string[], all: boolean): Option[] {
  if (all) return options
  const ticked = options.filter((o) => selected.includes(o.value))
  const rest = options
    .filter((o) => !selected.includes(o.value))
    .sort((a, b) => b.n - a.n)
    .slice(0, Math.max(0, TOP - ticked.length))
  return [...ticked, ...rest]
}

export interface CanvasFacetsProps {
  model: CanvasModel
  config: LibraryViewConfig
  counts: FacetCounts
  onToggle: (key: FilterKey, value: string) => void
  onWeightMin: (value: number) => void
  onMaterialOnly: (value: boolean) => void
  onScope: (value: 'all' | 'in' | 'out') => void
  materialCount: number
}

export default function CanvasFacets({
  model,
  config,
  counts,
  onToggle,
  onWeightMin,
  onMaterialOnly,
  onScope,
  materialCount,
}: CanvasFacetsProps) {
  const [allDomains, setAllDomains] = useState(false)
  const [allFrameworks, setAllFrameworks] = useState(false)
  const f = config.filters
  const n = (key: FilterKey, value: string) => counts[key]?.get(value) ?? 0
  const sel = (key: FilterKey) => f[key] ?? []
  const toggle = (key: FilterKey) => (value: string) => onToggle(key, value)
  const thing = config.rows === 'controls' ? 'controls' : 'evidence items'
  const evPlain = config.rows === 'controls' ? 'Keeps controls with at least one evidence item that matches.' : ''
  const myNames = model.teams.filter((t) => model.myTeamIds.has(t.id)).map((t) => t.name).join(', ')

  const domains = model.domains.map((d) => ({ value: d.code, label: d.code, sub: d.name, n: n('domain', d.code) }))
  const frameworks = model.frameworks.map((fw) => ({ value: fw.id, label: fw.label, n: n('framework', fw.id) }))
  const scope = f.scope?.[0] ?? 'all'

  return (
    <aside className="canvas-facets" aria-label="Filters">
      <Facet
        id="owner"
        title="Accountable team"
        plain={`Which team answers for the ${thing}.`}
        options={[
          { value: OWNER_MY, label: 'My teams', sub: myNames || undefined, n: n('owner', OWNER_MY) },
          // An archived team is offered only while rows still name it, or it is ticked.
          ...model.teams
            .filter((t) => !t.archived || n('owner', t.id) > 0 || sel('owner').includes(t.id))
            .map((t) => ({ value: t.id, label: t.name, n: n('owner', t.id) })),
          { value: OWNER_NONE, label: 'No accountable team', n: n('owner', OWNER_NONE) },
        ]}
        selected={sel('owner')}
        onToggle={toggle('owner')}
      />
      <Facet
        id="pptdf"
        title="Applicability"
        term="PPTDF"
        plain="What the control is mainly about: people, a process, technology, data or a facility."
        options={PPTDF_LABELS.map((v) => ({ value: v, label: v, n: n('pptdf', v) }))}
        selected={sel('pptdf')}
        onToggle={toggle('pptdf')}
      />
      <Facet
        id="csf"
        title="Security function"
        term="NIST CSF"
        plain="Where the control sits in the NIST Cybersecurity Framework."
        options={CSF.map((v) => ({ value: v, label: v, n: n('csf', v) }))}
        selected={sel('csf')}
        onToggle={toggle('csf')}
      />
      <Facet
        id="scrm"
        title="Supply chain focus"
        term="SCRM tiers"
        plain="The level of supply chain risk management the control serves. A control can serve more than one."
        options={SCRM.map((t) => ({ value: t.value, label: t.label, n: n('scrm', t.value) }))}
        selected={sel('scrm')}
        onToggle={toggle('scrm')}
      />
      <div className="canvas-facet" role="group" aria-labelledby="canvas-facet-weight">
        <div className="canvas-facet-head">
          <span className="canvas-facet-label" id="canvas-facet-weight">Weighting</span>
          <span className="canvas-facet-term">1 to 10</span>
        </div>
        <div className="canvas-facet-plain">How much the control matters relative to the others. 10 is material.</div>
        <div className="canvas-weight-row">
          <input
            type="range"
            min={1}
            max={10}
            step={1}
            value={config.weight_min}
            aria-label="Minimum weighting"
            onChange={(e) => onWeightMin(Number(e.target.value))}
          />
          <output>{config.weight_min === 1 ? 'Any' : `${config.weight_min} or more`}</output>
        </div>
        <label className="canvas-opt">
          <input type="checkbox" checked={config.material_only} onChange={(e) => onMaterialOnly(e.target.checked)} />
          <span className="canvas-opt-name">Material only</span>
          <span className="canvas-opt-n">{materialCount.toLocaleString()}</span>
        </label>
      </div>
      <Facet
        id="impl"
        title="Implementation status"
        plain={config.rows === 'evidence' ? 'Keeps evidence items that support a control in this state.' : ''}
        options={IMPL.map((v) => ({ value: v, label: label(v), n: n('impl', v) }))}
        selected={sel('impl')}
        onToggle={toggle('impl')}
      />
      <Facet
        id="system"
        title="Collected from"
        term="System"
        plain={`The system each evidence item comes from today. ${evPlain}`.trim()}
        options={[
          ...model.systems.map((v) => ({ value: v, label: v, n: n('system', v) })),
          { value: SYSTEM_NONE, label: SYSTEM_NONE_LABEL, n: n('system', SYSTEM_NONE) },
        ]}
        selected={sel('system')}
        onToggle={toggle('system')}
      >
        {model.systems.length === 0 && (
          <div className="canvas-facet-plain">No evidence item names a collecting system yet.</div>
        )}
      </Facet>
      <Facet
        id="fresh"
        title="Evidence freshness"
        plain={evPlain}
        options={FRESH.map((v) => ({ value: v.value, label: v.label, n: n('fresh', v.value) }))}
        selected={sel('fresh')}
        onToggle={toggle('fresh')}
      />
      <Facet
        id="domain"
        title="Domain"
        term="SCF"
        options={topOptions(domains, sel('domain'), allDomains)}
        selected={sel('domain')}
        onToggle={toggle('domain')}
      >
        {domains.length > TOP && (
          <button type="button" className="canvas-facet-more" onClick={() => setAllDomains((v) => !v)}>
            {allDomains ? 'Show fewer' : `Show all ${domains.length} domains`}
          </button>
        )}
      </Facet>
      <Facet
        id="framework"
        title="Framework"
        plain="Controls mapped to a framework."
        options={topOptions(frameworks, sel('framework'), allFrameworks)}
        selected={sel('framework')}
        onToggle={toggle('framework')}
      >
        {frameworks.length > TOP && (
          <button type="button" className="canvas-facet-more" onClick={() => setAllFrameworks((v) => !v)}>
            {allFrameworks ? 'Show fewer' : `Show all ${frameworks.length} frameworks`}
          </button>
        )}
      </Facet>
      <Facet
        id="basis"
        title="Obligation basis"
        options={BASIS.map((b) => ({ value: b.value, label: b.label, n: n('basis', b.value) }))}
        selected={sel('basis')}
        onToggle={toggle('basis')}
      />
      {config.mode === 'full-library' && (
        <div className="canvas-facet" role="radiogroup" aria-labelledby="canvas-facet-scope">
          <div className="canvas-facet-head">
            <span className="canvas-facet-label" id="canvas-facet-scope">Scope</span>
          </div>
          {([['all', 'All controls'], ['in', 'In scope'], ['out', 'Out of scope']] as const).map(([value, text]) => (
            <label key={value} className="canvas-opt">
              <input type="radio" name="canvas-scope" value={value} checked={scope === value} onChange={() => onScope(value)} />
              <span className="canvas-opt-name">{text}</span>
            </label>
          ))}
        </div>
      )}
    </aside>
  )
}
