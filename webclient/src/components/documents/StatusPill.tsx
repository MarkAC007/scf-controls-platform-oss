// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A document's status as the library shows it: a coloured mark and a label.
 *
 * The label is always in the page's main text colour on a neutral surface;
 * only the mark carries the colour. A tinted pill with tinted text fell below
 * 4.5:1 in several themes, and the mark's shape differs per status so the
 * colour is never the only signal.
 */
import { LIFECYCLE_LABELS, type LifecycleStatus } from '../../data/documentsApi'

export type PillStatus = LifecycleStatus | 'not_generated' | 'queued' | 'writing'

const LABELS: Record<PillStatus, string> = {
  ...LIFECYCLE_LABELS,
  not_generated: 'Not generated',
  queued: 'Queued',
  writing: 'Writing',
}

export default function StatusPill({ status }: { status: PillStatus }) {
  return (
    <span className={`doclib-status is-${status}`}>
      <span className="doclib-status-mark" aria-hidden="true" />
      {LABELS[status] ?? status}
    </span>
  )
}
