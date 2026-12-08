// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The "more actions" menu on a library row.
 *
 * Same keyboard contract as ExportMenu (arrows, Home, End, Escape, Tab), so
 * the two menus on this screen behave alike. `note` is a sentence shown at
 * the foot of the menu in place of an action that is not offered, so the
 * reader learns why it is missing rather than wondering where it went.
 */
import { useEffect, useRef, useState } from 'react'

export interface RowMenuItem {
  label: string
  onSelect: () => void
  danger?: boolean
}

interface Props {
  /** Names the row for assistive technology: "More actions for <label>". */
  label: string
  items: RowMenuItem[]
  note?: string | null
}

export default function RowMenu({ label, items, note }: Props) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const focusable = () => [
    ...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
  ]

  useEffect(() => {
    if (!open) return
    focusable()[0]?.focus()
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current?.contains(event.target as Node)) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  const close = (refocus: boolean) => {
    setOpen(false)
    if (refocus) buttonRef.current?.focus()
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!open) return
    const all = focusable()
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
        close(true)
        break
      case 'Tab':
        close(false)
        break
    }
  }

  return (
    <span className="doclib-menu" ref={wrapRef} onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className="doclib-menu-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`More actions for ${label}`}
        title="More actions"
        onClick={() => setOpen((v) => !v)}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <div ref={menuRef} className="doclib-menu-list" role="menu" aria-label={`Actions for ${label}`}>
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={`doclib-menu-item${item.danger ? ' is-danger' : ''}`}
              onClick={() => {
                close(true)
                item.onSelect()
              }}
            >
              {item.label}
            </button>
          ))}
          {note && <p className="doclib-menu-note">{note}</p>}
        </div>
      )}
    </span>
  )
}
