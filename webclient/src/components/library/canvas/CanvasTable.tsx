// SPDX-License-Identifier: AGPL-3.0-only
/** The canvas table: sticky header, sortable columns, collapsible groups, a row cap per screen. */
import type { KeyboardEvent, ReactNode } from 'react'
import type { LibraryViewConfig } from '../../../data/apiClient'
import {
  COLUMNS,
  label,
  ROW_CAP,
  SORTS,
  type CanvasLayout,
  type CanvasModel,
  type CanvasRow,
} from './canvasModel'
import { Chips, Due, FreshPill, ImplStatus, Pips, TeamTag, WeightBar } from './CanvasCells'

function uniq(values: string[]): string[] {
  return [...new Set(values)]
}

function Cell({ m, r, k, today }: { m: CanvasModel; r: CanvasRow; k: string; today: Date }): ReactNode {
  if (r.kind === 'c') {
    const c = r.c
    switch (k) {
      case 'id':
        return (
          <td className="canvas-idcell">
            <span className="canvas-id">{c.id}</span>
            <span className="canvas-nm">{c.name}</span>
          </td>
        )
      case 'intent': return <td className="canvas-intent"><span className="canvas-clamp2">{c.desc}</span></td>
      case 'pptdf': return <td><Chips values={c.pptdf} /></td>
      case 'csf': return <td>{c.csf ? <span className="canvas-chip">{c.csf}</span> : <span className="canvas-muted">None</span>}</td>
      case 'scrm': return <td><Pips values={c.scrm} /></td>
      case 'weight': return <td><WeightBar weight={c.weight} material={c.material} /></td>
      case 'impl': return <td><ImplStatus c={c} /></td>
      case 'team': return <td><TeamTag m={m} accountable={c.accountable} inScope={c.inScope} /></td>
      case 'evidence':
        return (
          <td>
            {c.ev.length ? (
              <>
                <span className="canvas-chip">{c.ev.length} item{c.ev.length === 1 ? '' : 's'}</span>
                <div className="canvas-mono canvas-muted canvas-evids">
                  {c.ev.slice(0, 2).join(', ')}{c.ev.length > 2 ? ', …' : ''}
                </div>
              </>
            ) : <span className="canvas-muted">None asked</span>}
          </td>
        )
      case 'fw':
        return (
          <td className="canvas-fw">
            {c.fw.length
              ? <span className="canvas-clamp2"><Chips values={c.fw.map((id) => m.frameworkLabel.get(id) ?? id)} /></span>
              : <span className="canvas-muted">None</span>}
          </td>
        )
      case 'scope':
        return (
          <td>
            <span className={`canvas-pill status-tone--${c.inScope ? 'done' : 'closed'}`}>
              {c.inScope ? 'In scope' : 'Out of scope'}
            </span>
          </td>
        )
      default: return <td />
    }
  }
  const { e, cs } = r
  switch (k) {
    case 'id':
      return (
        <td className="canvas-idcell">
          <span className="canvas-id">{e.id}</span>
          <span className="canvas-nm">{e.title}</span>
        </td>
      )
    case 'why': {
      const lead = cs[0]
      return (
        <td className="canvas-why">
          <span className="canvas-cid">{lead.id}</span> {lead.name}
          {cs.length > 1 && <span className="canvas-more"> +{cs.length - 1} more control{cs.length === 2 ? '' : 's'}</span>}
          {e.desc && <span className="canvas-txt canvas-clamp2">{e.desc}</span>}
        </td>
      )
    }
    case 'pptdf': return <td><Chips values={uniq(cs.flatMap((c) => c.pptdf))} /></td>
    case 'csf': return <td><Chips values={uniq(cs.map((c) => c.csf ?? '').filter(Boolean))} /></td>
    case 'scrm': return <td><Pips values={uniq(cs.flatMap((c) => c.scrm))} /></td>
    case 'team': return <td><TeamTag m={m} accountable={e.accountable} inScope={e.anyInScope} /></td>
    case 'system': return <td>{e.system ?? <span className="canvas-muted">None yet</span>}</td>
    case 'freq': return <td>{e.freq ? label(e.freq) : <span className="canvas-muted">Not set</span>}</td>
    case 'due': return <td><Due next={e.next} today={today} /></td>
    case 'fresh': return <td><FreshPill fresh={e.fresh} /></td>
    default: return <td />
  }
}

export interface CanvasTableProps {
  model: CanvasModel
  config: LibraryViewConfig
  layout: CanvasLayout
  selected: Set<string>
  sheetKey: string | null
  today: Date
  empty: ReactNode
  onSort: (key: string) => void
  onToggleGroup: (id: string) => void
  onToggleRow: (key: string) => void
  onToggleAll: (keys: string[], on: boolean) => void
  onOpen: (key: string) => void
  onMore: () => void
}

export default function CanvasTable({
  model,
  config,
  layout,
  selected,
  sheetKey,
  today,
  empty,
  onSort,
  onToggleGroup,
  onToggleRow,
  onToggleAll,
  onOpen,
  onMore,
}: CanvasTableProps) {
  const cols = COLUMNS[config.rows].filter((c) => config.columns.includes(c.key))
  const span = cols.length + 1
  const sortKey = config.sort?.key ?? 'id'
  const sortDir = config.sort?.dir ?? 'asc'
  const grouped = layout.groups.length > 0 && layout.groups[0].label !== ''
  const visibleKeys = layout.visible.map((r) => r.key)
  const allOn = visibleKeys.length > 0 && visibleKeys.every((k) => selected.has(k))

  const onRowKey = (event: KeyboardEvent<HTMLTableRowElement>, key: string) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen(key)
    }
  }

  return (
    <table className="canvas-grid">
      <thead>
        <tr>
          <th className="canvas-chk canvas-nosort">
            <input
              type="checkbox"
              checked={allOn}
              disabled={!visibleKeys.length}
              aria-label="Select every row shown"
              onChange={(e) => onToggleAll(visibleKeys, e.target.checked)}
            />
          </th>
          {cols.map((c) => {
            const sortable = Boolean(SORTS[c.key])
            const active = sortKey === c.key
            return (
              <th
                key={c.key}
                className={sortable ? undefined : 'canvas-nosort'}
                aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
              >
                {sortable ? (
                  <button type="button" className="canvas-th-btn" onClick={() => onSort(c.key)}>
                    {c.label}
                    {active && <span className="canvas-arr" aria-hidden="true">{sortDir === 'asc' ? '↑' : '↓'}</span>}
                  </button>
                ) : c.label}
              </th>
            )
          })}
        </tr>
      </thead>
      <tbody>
        {layout.groups.map((g) => (
          <GroupRows
            key={g.id}
            grouped={grouped}
            group={g}
            span={span}
            onToggleGroup={onToggleGroup}
          >
            {g.rows.map((r) => {
              const isSel = selected.has(r.key)
              return (
                <tr
                  key={`${g.id}|${r.key}`}
                  className={`canvas-row${isSel ? ' sel' : ''}${sheetKey === r.key ? ' open' : ''}`}
                  tabIndex={0}
                  onClick={() => onOpen(r.key)}
                  onKeyDown={(event) => onRowKey(event, r.key)}
                >
                  <td className="canvas-chk" onClick={(event) => event.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={isSel}
                      aria-label={`Select ${r.key}`}
                      onChange={() => onToggleRow(r.key)}
                    />
                  </td>
                  {cols.map((c) => <Cell key={c.key} m={model} r={r} k={c.key} today={today} />)}
                </tr>
              )
            })}
          </GroupRows>
        ))}
        {layout.total === 0 && (
          <tr>
            <td colSpan={span}>{empty}</td>
          </tr>
        )}
        {layout.more > 0 && (
          <tr>
            <td colSpan={span}>
              <div className="canvas-more-rows">
                <button type="button" className="canvas-btn" onClick={onMore}>
                  Show {Math.min(ROW_CAP, layout.more).toLocaleString()} more rows
                </button>
              </div>
            </td>
          </tr>
        )}
      </tbody>
    </table>
  )
}

function GroupRows({
  grouped,
  group,
  span,
  onToggleGroup,
  children,
}: {
  grouped: boolean
  group: CanvasLayout['groups'][number]
  span: number
  onToggleGroup: (id: string) => void
  children: ReactNode
}) {
  return (
    <>
      {grouped && (
        <tr className="canvas-grp">
          <td colSpan={span}>
            <button
              type="button"
              aria-expanded={!group.collapsed}
              aria-label={`${group.collapsed ? 'Expand' : 'Collapse'} group ${group.label}`}
              onClick={() => onToggleGroup(group.id)}
            >
              {group.collapsed ? '▶' : '▼'}
            </button>
            {group.label}
            <span className="canvas-gn">{group.count.toLocaleString()}</span>
            {group.critical > 0 && <span className="canvas-gsub">{group.critical} critical</span>}
          </td>
        </tr>
      )}
      {children}
    </>
  )
}
