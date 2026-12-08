// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A board card with fixed slots, filled by each screen's adapter:
 *
 *   top     id (mono) · type or source chip · priority · Move
 *   title   opens the item (or links to it)
 *   meta    link chips (control, risk, evidence, clause), due
 *   body    anything the screen adds below (a measurement, the assignee, the team)
 *   footer  avatar, counts, due
 *   error   a refused change, said on the card it was made on
 *
 * An overdue card is edged in red. The card opens from anywhere on it, except its own controls,
 * a text selection or the end of a drag (the board swallows that click).
 */
import type { ReactNode } from 'react'

import AppLink, { type AppDestination } from '../AppLink'

export interface CardModel {
  /** Plain text: the title, and the name of the card, its Move button and its menu. */
  title: string
  /** The title links here, rather than opening the item with the board's `onOpen`. */
  titleLink?: AppDestination
  /** The item's short id, e.g. TSK-0142. */
  id?: ReactNode
  /** Its type or source. Drawn on the drag ghost too. */
  chip?: ReactNode
  priority?: { label: string; className?: string }
  meta?: ReactNode
  body?: ReactNode
  footer?: ReactNode
  overdue?: boolean
}

export interface WorkCardProps {
  itemId: string
  model: CardModel
  /** The Move menu button, when the card may move. */
  move?: ReactNode
  movable: boolean
  busy: boolean
  /** Being dragged: it stays in its place, faded, while its ghost moves. */
  lifted: boolean
  menuOpen: boolean
  error?: string
  onOpen: () => void
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void
}

const OWN_CONTROLS = 'button, a, input, select, textarea, label, [role="menu"]'

/** A card opens from anywhere on it, except its own controls or a text selection. */
function openFromCard(event: React.MouseEvent<HTMLElement>) {
  const target = event.target as HTMLElement
  if (target.closest(OWN_CONTROLS)) return
  if (window.getSelection()?.toString()) return
  event.currentTarget.querySelector<HTMLElement>('.work-card-title')?.click()
}

export default function WorkCard({ itemId, model, move, movable, busy, lifted, menuOpen, error, onOpen, onPointerDown }: WorkCardProps) {
  const titleId = `work-card-title-${itemId}`
  const className = [
    'work-card',
    model.overdue && 'work-card--overdue',
    movable && 'work-card--movable',
    lifted && 'work-card--lifted',
    menuOpen && 'work-card--menu-open',
  ].filter(Boolean).join(' ')

  return (
    <article
      className={className}
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      data-card-id={itemId}
      onClick={openFromCard}
      onPointerDown={onPointerDown}
    >
      <div className="work-card-top">
        {model.id && <span className="work-card-id">{model.id}</span>}
        {model.chip}
        {model.priority && (
          <span className={`work-card-priority${model.priority.className ? ` ${model.priority.className}` : ''}`}>
            {model.priority.label}
          </span>
        )}
        {move}
      </div>

      {model.titleLink ? (
        <AppLink to={model.titleLink} className="work-card-title">
          <span id={titleId}>{model.title}</span>
        </AppLink>
      ) : (
        <button type="button" className="work-card-title" onClick={onOpen}>
          <span id={titleId}>{model.title}</span>
        </button>
      )}

      {model.meta && <div className="work-card-meta">{model.meta}</div>}
      {model.body}
      {model.footer && <div className="work-card-foot">{model.footer}</div>}
      {error && <p className="work-card-error" role="alert">{error}</p>}
    </article>
  )
}
