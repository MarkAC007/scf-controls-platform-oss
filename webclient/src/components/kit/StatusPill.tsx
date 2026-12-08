// SPDX-License-Identifier: AGPL-3.0-only
/** A status, shown read-only: a dot and a label in the status's tone. */
import { toneClass, type StatusTone } from './statusTone'

export interface StatusPillProps {
  tone: StatusTone
  label: string
}

export default function StatusPill({ tone, label }: StatusPillProps) {
  return <span className={`status-pill ${toneClass(tone)}`}>{label}</span>
}
