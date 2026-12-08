// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one status palette every board and list draws from. A screen maps its own statuses onto
 * these six tones; the colours live in styles.css as `--status-<tone>` and `--status-<tone>-bg`,
 * light and dark, and nothing else picks a status colour.
 *
 *   open       not started, open           slate
 *   progress   in progress                 blue
 *   action     action required             orange
 *   submitted  submitted, waiting on review purple
 *   done       completed, accepted         green
 *   closed     won't do, cancelled         muted grey
 */
export type StatusTone = 'open' | 'progress' | 'action' | 'submitted' | 'done' | 'closed'

export const STATUS_TONES: readonly StatusTone[] = ['open', 'progress', 'action', 'submitted', 'done', 'closed']

/** The class that sets `--tone` and `--tone-bg` for an element and everything inside it. */
export function toneClass(tone: StatusTone): string {
  return `status-tone--${tone}`
}
