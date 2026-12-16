// SPDX-License-Identifier: AGPL-3.0-only
/** The small pieces a canvas cell and the detail sheet are drawn from. */
import type { CSSProperties } from 'react'
import { FRESHNESS_RULE } from '../../../data/freshnessRule'
import { toneClass, type StatusTone } from '../../kit/statusTone'
import {
  dayDiff,
  formatDay,
  FRESH_LABEL,
  label,
  SCRM,
  type CanvasControl,
  type CanvasModel,
  type FreshKey,
} from './canvasModel'

const FRESH_TONE: Record<FreshKey, StatusTone> = {
  red: 'failed',
  amber: 'action',
  unknown: 'open',
  green: 'done',
  untracked: 'closed',
}

export function FreshPill({ fresh }: { fresh: FreshKey }) {
  const title = fresh === 'untracked'
    ? 'Not tracked: no collection record, or no freshness reading for it yet.'
    : FRESHNESS_RULE[fresh]
  return (
    <span className={`canvas-pill ${toneClass(FRESH_TONE[fresh])}`} title={title}>
      {FRESH_LABEL.get(fresh)}
    </span>
  )
}

export function Chips({ values }: { values: string[] }) {
  return (
    <>
      {values.map((v) => <span key={v} className="canvas-chip">{v}</span>)}
    </>
  )
}

export function Pips({ values }: { values: string[] }) {
  return (
    <span className="canvas-pips">
      {SCRM.map((t) => {
        const on = values.includes(t.value)
        return (
          <span key={t.value} className={`canvas-pip${on ? ' on' : ''}`} title={on ? t.label : `${t.label}: not a focus`}>
            {t.short}
          </span>
        )
      })}
    </span>
  )
}

export function WeightBar({ weight, material }: { weight: number; material: boolean }) {
  return (
    <>
      <span className="canvas-weight" title={`Relative control weighting ${weight} of 10`}>
        <span className="canvas-weight-track">
          <span
            className={`canvas-weight-fill${weight >= 8 ? ' high' : ''}`}
            style={{ '--canvas-fill': `${weight * 10}%` } as CSSProperties}
          />
        </span>
        <span className="canvas-weight-val">{weight}</span>
      </span>
      {material && <span className="canvas-material">Material</span>}
    </>
  )
}

/** The implementation status as the list and the control page show it. */
export function ImplStatus({ c, withMaturity = true }: { c: CanvasControl; withMaturity?: boolean }) {
  if (!c.inScope) return <span className="canvas-muted">Not in scope</span>
  return (
    <>
      {c.impl
        ? <span className={`control-detail-status-chip is-${c.impl}`}>{label(c.impl)}</span>
        : <span className="canvas-muted">No implementation record</span>}
      {withMaturity && c.maturity && <div className="canvas-mono canvas-muted canvas-maturity">Maturity {c.maturity}</div>}
    </>
  )
}

export function TeamTag({
  m,
  accountable,
  inScope,
}: { m: CanvasModel; accountable: string | null; inScope: boolean }) {
  if (accountable) {
    const mine = m.myTeamIds.has(accountable)
    return (
      <span className={`canvas-team${mine ? ' mine' : ''}`}>
        <i aria-hidden="true" />
        {m.teamName.get(accountable) ?? 'Unknown team'}
      </span>
    )
  }
  if (inScope) {
    return (
      <span className="canvas-noteam">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M6 1.5 11 10.5H1Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
          <path d="M6 5v2.4M6 8.8v.1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
        No accountable team
      </span>
    )
  }
  return <span className="canvas-muted">Not in scope</span>
}

export function Due({ next, today }: { next: string | null; today: Date }) {
  if (!next) return <span className="canvas-muted">Not scheduled</span>
  const n = dayDiff(next, today)
  return (
    <span className="canvas-due">
      {formatDay(next)}
      {n < 0 && <small className="late">{-n} day{n === -1 ? '' : 's'} overdue</small>}
      {n >= 0 && n <= 14 && <small className="soon">Due in {n} day{n === 1 ? '' : 's'}</small>}
    </span>
  )
}
