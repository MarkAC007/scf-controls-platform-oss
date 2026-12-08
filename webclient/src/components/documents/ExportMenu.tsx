// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The reader's Export button and the menu of formats it opens (#1401).
 *
 * Three equal buttons for PDF, Word and Markdown took a third of the masthead
 * for an action most visits never take. One button, one plain ARIA menu: arrow
 * keys, Home and End move between the formats; Escape closes and puts focus
 * back on the button (and is consumed, so it does not also close the reader);
 * Tab or a press anywhere else closes it.
 */
import { useEffect, useRef, useState } from 'react'
import type { ExportFormat } from '../../data/documentsApi'

const FORMATS: Array<{ format: ExportFormat; label: string }> = [
  { format: 'pdf', label: 'PDF' },
  { format: 'docx', label: 'Word' },
  { format: 'md', label: 'Markdown' },
]

export default function ExportMenu({ onExport }: { onExport: (format: ExportFormat) => void }) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const items = () => [
    ...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
  ]

  useEffect(() => {
    if (!open) return
    items()[0]?.focus()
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
      // The reader pages between documents on Left/Right and closes on
      // Escape, both on `window`. Inside an open menu the keys are the menu's.
      case 'ArrowLeft':
      case 'ArrowRight':
        event.preventDefault()
        event.stopPropagation()
        break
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
    <span className="doc-export" ref={wrapRef} onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className="btn-secondary"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        Export <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div ref={menuRef} className="doc-export-menu" role="menu" aria-label="Export as">
          {FORMATS.map(({ format, label }) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="doc-export-item"
              onClick={() => {
                close(true)
                onExport(format)
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </span>
  )
}
