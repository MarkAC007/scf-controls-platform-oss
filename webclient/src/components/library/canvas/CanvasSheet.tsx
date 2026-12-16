// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The detail sheet: one row in full, SCF text verbatim, stepping through the
 * rows on view. Escape closes it.
 */
import { useRef } from 'react'
import { useFocusTrap } from '../../../hooks/useFocusTrap'
import { useModalDismiss } from '../../../hooks/useModalDismiss'
import { type CanvasControl, type CanvasEvidence, type CanvasModel, type CanvasRow, label } from './canvasModel'
import { Chips, Due, FreshPill, ImplStatus, Pips, TeamTag, WeightBar } from './CanvasCells'

export interface CanvasSheetProps {
  model: CanvasModel
  rows: CanvasRow[]
  index: number
  today: Date
  catalogVersion: string | null
  canEdit: boolean
  scopeBusy: boolean
  onClose: () => void
  onStep: (delta: number) => void
  onOpenControl: (scfId: string) => void
  onOpenEvidence?: (evidenceId: string) => void
  onScope: (c: CanvasControl) => void
}

function ver(version: string | null): string {
  return version ? `SCF ${version}` : 'SCF'
}

function EvidenceItem({ m, e, today }: { m: CanvasModel; e: CanvasEvidence; today: Date }) {
  return (
    <div className="canvas-item">
      <div className="canvas-item-top">
        <span className="canvas-item-id">{e.id}</span>
        <span className="canvas-item-nm">{e.title}</span>
      </div>
      {e.desc && <div className="canvas-item-txt">{e.desc}</div>}
      <div className="canvas-item-meta">
        <FreshPill fresh={e.fresh} />
        <TeamTag m={m} accountable={e.accountable} inScope={e.anyInScope} />
        <span>{e.system ? `From ${e.system}` : 'No source yet'}</span>
        {e.freq && <span>{label(e.freq)}</span>}
        {e.next && <span>Next due <Due next={e.next} today={today} /></span>}
      </div>
    </div>
  )
}

function ControlItem({ m, c }: { m: CanvasModel; c: CanvasControl }) {
  return (
    <div className="canvas-item">
      <div className="canvas-item-top">
        <span className="canvas-item-id">{c.id}</span>
        <span className="canvas-item-nm">{c.name}</span>
      </div>
      <div className="canvas-item-txt">{c.desc}</div>
      <div className="canvas-item-meta">
        <Chips values={c.pptdf} />
        {c.csf && <span className="canvas-chip">{c.csf}</span>}
        <Pips values={c.scrm} />
        <span>Weighting {c.weight}{c.material ? ' · Material' : ''}</span>
        <TeamTag m={m} accountable={c.accountable} inScope={c.inScope} />
      </div>
    </div>
  )
}

export default function CanvasSheet({
  model: m,
  rows,
  index,
  today,
  catalogVersion,
  canEdit,
  scopeBusy,
  onClose,
  onStep,
  onOpenControl,
  onOpenEvidence,
  onScope,
}: CanvasSheetProps) {
  const ref = useRef<HTMLElement>(null)
  useFocusTrap(ref, true)
  useModalDismiss(true, onClose)
  const r = rows[index]
  if (!r) return null

  const openFull = r.kind === 'c'
    ? () => onOpenControl(r.c.id)
    : onOpenEvidence ? () => onOpenEvidence(r.e.id) : null

  let body
  let foot
  if (r.kind === 'c') {
    const c = r.c
    const evs = c.ev.map((id) => m.evidenceById.get(id)).filter((e): e is CanvasEvidence => Boolean(e))
    body = (
      <>
        <h2>{c.name}</h2>
        <div className="canvas-sheet-tags">
          <span className="canvas-chip">{c.dom} · {m.domainName.get(c.dom) ?? ''}</span>
          <Chips values={c.pptdf} />
          {c.csf && <span className="canvas-chip">{c.csf}</span>}
          <Pips values={c.scrm} />
        </div>
        <section className="canvas-sheet-sec">
          <h5>Control intent <span>{ver(catalogVersion)} · {c.id} · verbatim</span></h5>
          <div className="canvas-verbatim">{c.desc}</div>
        </section>
        <section className="canvas-sheet-sec">
          <h5>What to provide <span>{evs.length} evidence item{evs.length === 1 ? '' : 's'}</span></h5>
          {evs.length
            ? evs.map((e) => <EvidenceItem key={e.id} m={m} e={e} today={today} />)
            : <p className="canvas-muted">The catalogue asks for no evidence item against this control.</p>}
        </section>
        <section className="canvas-sheet-sec">
          <h5>Ownership and weighting</h5>
          <dl className="canvas-props">
            <dt>Accountable team</dt>
            <dd><TeamTag m={m} accountable={c.accountable} inScope={c.inScope} /></dd>
            <dt>Implementation</dt>
            <dd><ImplStatus c={c} /></dd>
            <dt>Weighting</dt>
            <dd><WeightBar weight={c.weight} material={c.material} /></dd>
            <dt>Frameworks</dt>
            <dd>
              {c.fw.length
                ? <Chips values={c.fw.map((id) => m.frameworkLabel.get(id) ?? id)} />
                : <span className="canvas-muted">None</span>}
            </dd>
            <dt>Scope</dt>
            <dd>{c.inScope ? 'In scope' : 'Out of scope'}</dd>
          </dl>
        </section>
      </>
    )
    foot = (
      <>
        <button type="button" className="canvas-btn primary" onClick={() => onOpenControl(c.id)}>Open control</button>
        {canEdit && (
          <button type="button" className="canvas-btn" disabled={scopeBusy} onClick={() => onScope(c)}>
            {c.inScope ? 'Remove from scope' : 'Add to scope'}
          </button>
        )}
      </>
    )
  } else {
    const { e, cs } = r
    const others = e.controls.length - cs.length
    body = (
      <>
        <h2>{e.title}</h2>
        <div className="canvas-sheet-tags">
          {e.area && <span className="canvas-chip">{e.area}</span>}
          <FreshPill fresh={e.fresh} />
        </div>
        {e.desc && (
          <section className="canvas-sheet-sec">
            <h5>What to provide <span>{ver(catalogVersion)} evidence request list · {e.id} · verbatim</span></h5>
            <div className="canvas-verbatim">{e.desc}</div>
          </section>
        )}
        <section className="canvas-sheet-sec">
          <h5>
            Why it is asked{' '}
            <span>
              {cs.length} control{cs.length === 1 ? '' : 's'} in this view{others > 0 ? `, ${others} more outside it` : ''}
            </span>
          </h5>
          {cs.map((c) => <ControlItem key={c.id} m={m} c={c} />)}
        </section>
        <section className="canvas-sheet-sec">
          <h5>Collection</h5>
          <dl className="canvas-props">
            <dt>Accountable team</dt>
            <dd><TeamTag m={m} accountable={e.accountable} inScope={e.anyInScope} /></dd>
            <dt>Collected from</dt>
            <dd>{e.system ?? <span className="canvas-muted">None yet</span>}</dd>
            <dt>Frequency</dt>
            <dd>{e.freq ? label(e.freq) : <span className="canvas-muted">Not set</span>}</dd>
            <dt>Next due</dt>
            <dd><Due next={e.next} today={today} /></dd>
          </dl>
        </section>
      </>
    )
    foot = onOpenEvidence
      ? <button type="button" className="canvas-btn primary" onClick={() => onOpenEvidence(e.id)}>Open evidence item</button>
      : null
  }

  return (
    <>
      <div className="canvas-scrim" onClick={onClose} aria-hidden="true" />
      <aside ref={ref} className="canvas-sheet" role="dialog" aria-modal="true" aria-label={`${r.key} detail`} tabIndex={-1}>
        <div className="canvas-sheet-head">
          <span className="canvas-sheet-id">{r.key}</span>
          <span className="canvas-sheet-pos">{index + 1} of {rows.length}</span>
          <div className="canvas-sheet-nav">
            <button type="button" className="canvas-icon-btn" aria-label="Previous" disabled={index === 0} onClick={() => onStep(-1)}>↑</button>
            <button type="button" className="canvas-icon-btn" aria-label="Next" disabled={index === rows.length - 1} onClick={() => onStep(1)}>↓</button>
            {openFull && (
              <button type="button" className="canvas-icon-btn" aria-label="Open as a full page" title="Open as a full page" onClick={openFull}>⤢</button>
            )}
            <button type="button" className="canvas-icon-btn" aria-label="Close" onClick={onClose}>✕</button>
          </div>
        </div>
        <div className="canvas-sheet-body">{body}</div>
        {foot && <div className="canvas-sheet-foot">{foot}</div>}
      </aside>
    </>
  )
}
