// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A card's Move button and the menu of columns it opens: the way to move a card for a keyboard,
 * a screen reader and a phone. A plain ARIA menu button, so it needs no instructions. The button
 * is also the touch handle a finger drags the card by.
 *
 * The menu lists the columns the card may go to, its own ticked; a move that asks for something
 * first (a reason, a confirmation) ends in "…". Arrow keys, Home and End move between them;
 * Escape closes and puts focus back on the button; Tab or a press elsewhere closes it.
 */
import { useEffect, useRef } from 'react'

import { toneClass, type StatusTone } from './statusTone'

export interface MoveOption {
  key: string
  label: string
  tone: StatusTone
  /** The move opens a dialog first: its label ends in "…". */
  asks?: boolean
}

const GRIP = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="3" r="1.2" /><circle cx="9" cy="3" r="1.2" />
    <circle cx="5" cy="7" r="1.2" /><circle cx="9" cy="7" r="1.2" />
    <circle cx="5" cy="11" r="1.2" /><circle cx="9" cy="11" r="1.2" />
  </svg>
)

const CHECK = (
  <svg className="work-card-menu-check" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

function Menu({ title, current, options, onChoose, onClose }: {
  title: string
  current: string
  options: MoveOption[]
  onChoose: (key: string) => void
  /** `refocus`: put focus back on the Move button (Escape), rather than leave it where it went (Tab, a click away). */
  onClose: (refocus: boolean) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])]

  useEffect(() => {
    // Start on the first column the card is not in: the one it is in is not a move.
    const all = items()
    ;(all.find(el => el.getAttribute('aria-checked') !== 'true') ?? all[0])?.focus()
  }, [])

  // A press anywhere else closes the menu. The Move button is left out: it toggles the menu itself.
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (ref.current?.parentElement?.contains(target)) return
      close.current(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [])

  const onKeyDown = (event: React.KeyboardEvent) => {
    const all = items()
    const at = all.indexOf(document.activeElement as HTMLElement)
    const go = (index: number) => {
      event.preventDefault()
      all[(index + all.length) % all.length]?.focus()
    }
    switch (event.key) {
      case 'ArrowDown': go(at + 1); break
      case 'ArrowUp': go(at - 1); break
      case 'Home': go(0); break
      case 'End': go(all.length - 1); break
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
        break
      case 'Tab':
        onClose(false)
        break
    }
  }

  return (
    <div ref={ref} className="work-card-menu" role="menu" aria-label={`Move ${title} to`} onKeyDown={onKeyDown}>
      <div className="work-card-menu-label" aria-hidden="true">Move to</div>
      {options.map(option => (
        <button
          key={option.key}
          type="button"
          role="menuitemradio"
          aria-checked={option.key === current}
          tabIndex={-1}
          className="work-card-menu-item"
          onClick={() => onChoose(option.key)}
        >
          <span className={`work-board-dot ${toneClass(option.tone)}`} aria-hidden="true" />
          <span className="work-card-menu-text">{option.label}{option.asks ? '…' : ''}</span>
          {option.key === current && CHECK}
        </button>
      ))}
    </div>
  )
}

export interface MoveMenuProps {
  /** The card's id: the button carries it as `data-move-handle`, so focus can find it again. */
  itemId: string
  /** The card's title, for the button's and the menu's names. */
  title: string
  /** The column the card is in. */
  current: string
  options: MoveOption[]
  open: boolean
  /** A move is being saved: the button waits (marked, not disabled, so it keeps focus). */
  busy: boolean
  onToggle: () => void
  onChoose: (key: string) => void
  onClose: (refocus: boolean) => void
}

export default function MoveMenu({ itemId, title, current, options, open, busy, onToggle, onChoose, onClose }: MoveMenuProps) {
  return (
    <span className="work-card-move">
      <button
        type="button"
        className="work-card-handle"
        data-move-handle={itemId}
        aria-label={`Move ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        // Not `disabled`: a disabled button drops focus, and focus is on it after a move.
        aria-disabled={busy || undefined}
        title="Move (drag, or choose a column)"
        onClick={() => { if (!busy) onToggle() }}
      >
        {GRIP}
      </button>
      {open && <Menu title={title} current={current} options={options} onChoose={onChoose} onClose={onClose} />}
    </span>
  )
}
