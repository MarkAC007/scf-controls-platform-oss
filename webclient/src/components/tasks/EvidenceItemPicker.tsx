// SPDX-License-Identifier: AGPL-3.0-only
/**
 * EvidenceItemPicker — choose the evidence item a new task is for.
 *
 * A task is work on one tracked evidence item, and the API wants that item's
 * tracking row id (a UUID), not the evidence id a person reads (`E-GOV-01`).
 * When the creation form is opened from an evidence item the id is already
 * known and this picker is not shown. When it is opened from Task Management's
 * "New task" nothing is known yet, and this is the first field.
 *
 * It is a combobox: a search box that filters a listbox of the organisation's
 * tracked items by every typed word, against both the id and the catalogue
 * title. The keyboard model follows the WAI-ARIA combobox pattern with manual
 * selection: arrows, Home and End move the active option, Enter picks it, and
 * Escape closes the list.
 *
 * Escape needs care. `useModalDismiss` listens on `document` in the capture
 * phase and closes the whole modal before React's own handlers ever see the
 * key, so an `onKeyDown` on the input cannot keep the modal open. While the
 * list is open, and only for keys pressed inside this picker, a capture
 * listener on `window` (which runs before `document`) takes the key, closes the
 * list and stops it there. With the list closed, Escape is the modal's again.
 */
import React, { useEffect, useId, useMemo, useRef, useState } from 'react'

import { getEvidenceTracking } from '../../data/apiClient'
import { fetchBulkEvidence } from '../../data/catalogApi'

export interface PickedEvidence {
  /** The evidence tracking row's id: what a task's `evidence_tracking_id` holds. */
  trackingId: string
  /** The evidence id as people read it, e.g. `E-GOV-01`. */
  evidenceId: string
  /** The catalogue title, or '' when the catalogue could not be read. */
  title: string
}

interface EvidenceItemPickerProps {
  organizationId: string
  value: PickedEvidence | null
  onChange: (next: PickedEvidence | null) => void
  disabled?: boolean
  /** Prefix for the element ids, so two pickers on one page cannot collide. */
  idPrefix?: string
  /** The parent's validation says this field is wrong. */
  invalid?: boolean
  /** Id of the parent's message about this field, added to the input's description. */
  describedBy?: string
}

/** Past this many matches the list asks for a narrower search instead of growing. */
export const EVIDENCE_PICKER_VISIBLE_LIMIT = 50

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; detail: string }
  | { status: 'ready'; items: PickedEvidence[] }

/** The API's own words for a failed load, or '' when it sent only a status line. */
function loadErrorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : ''
  return message && !/^API Error: \d+/.test(message) ? message : ''
}

async function loadEvidenceItems(organizationId: string): Promise<PickedEvidence[]> {
  const [rows, catalog] = await Promise.all([
    getEvidenceTracking(organizationId),
    // Titles make the list easier to read but are not needed to pick: without
    // them the items are still listed, by id.
    fetchBulkEvidence().catch(() => null),
  ])
  return rows
    // A row without its tracking id cannot be the parent of a task.
    .filter(row => typeof row.id === 'string' && row.id !== '')
    .map(row => {
      const entry = catalog?.[row.evidence_id]
      return {
        trackingId: row.id,
        evidenceId: row.evidence_id ?? '',
        title: entry?.artifact_title ?? entry?.evidence_title ?? '',
      }
    })
    .sort((a, b) => a.evidenceId.localeCompare(b.evidenceId, undefined, { numeric: true }))
}

/** True when every word of the query appears in the item's id or title. */
export function matchesEvidenceQuery(item: PickedEvidence, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = `${item.evidenceId} ${item.title}`.toLowerCase()
  return words.every(word => haystack.includes(word))
}

export default function EvidenceItemPicker({
  organizationId,
  value,
  onChange,
  disabled = false,
  idPrefix,
  invalid = false,
  describedBy,
}: EvidenceItemPickerProps) {
  const generatedId = useId()
  const base = idPrefix ?? `evidence-picker${generatedId}`
  const inputId = `${base}-evidence-search`
  const labelId = `${base}-evidence-label`
  const listId = `${base}-evidence-options`
  const statusId = `${base}-evidence-status`
  const optionId = (index: number) => `${listId}-${index}`

  const [load, setLoad] = useState<LoadState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)

  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const changeRef = useRef<HTMLButtonElement>(null)
  /** Where focus goes once the search box and the picked row have swapped places. */
  const focusNext = useRef<'search' | 'change' | null>(null)

  useEffect(() => {
    let current = true
    setLoad({ status: 'loading' })
    loadEvidenceItems(organizationId).then(
      items => { if (current) setLoad({ status: 'ready', items }) },
      error => { if (current) setLoad({ status: 'error', detail: loadErrorDetail(error) }) },
    )
    return () => { current = false }
  }, [organizationId, attempt])

  const items = useMemo(() => (load.status === 'ready' ? load.items : []), [load])
  const matches = useMemo(() => items.filter(item => matchesEvidenceQuery(item, query)), [items, query])
  const visible = matches.slice(0, EVIDENCE_PICKER_VISIBLE_LIMIT)
  const hiddenCount = matches.length - visible.length

  const searchable = load.status === 'ready' && items.length > 0 && !disabled
  const listOpen = open && searchable && value === null

  useEffect(() => {
    if (focusNext.current === 'search') inputRef.current?.focus()
    if (focusNext.current === 'change') changeRef.current?.focus()
    focusNext.current = null
  })

  useEffect(() => {
    if (!listOpen) return
    const closeListOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (!(event.target instanceof Node) || !rootRef.current?.contains(event.target)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      setOpen(false)
      setActiveIndex(-1)
    }
    window.addEventListener('keydown', closeListOnEscape, true)
    return () => window.removeEventListener('keydown', closeListOnEscape, true)
  }, [listOpen])

  useEffect(() => {
    if (!listOpen || activeIndex < 0) return
    // jsdom has no scrollIntoView; browsers all do.
    document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [listOpen, activeIndex, listId])

  const pick = (item: PickedEvidence) => {
    onChange(item)
    setQuery('')
    setOpen(false)
    setActiveIndex(-1)
    focusNext.current = 'change'
  }

  const startChange = () => {
    onChange(null)
    setOpen(true)
    setActiveIndex(-1)
    focusNext.current = 'search'
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const last = visible.length - 1
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        if (!listOpen) {
          setOpen(true)
          setActiveIndex(last >= 0 ? 0 : -1)
        } else {
          setActiveIndex(index => Math.min(index + 1, last))
        }
        return
      case 'ArrowUp':
        event.preventDefault()
        if (!listOpen) {
          setOpen(true)
          setActiveIndex(last)
        } else {
          setActiveIndex(index => (last < 0 ? -1 : Math.max(index - 1, 0)))
        }
        return
      case 'Home':
      case 'End':
        // With the list closed these move the caret, as in any text box.
        if (!listOpen || last < 0) return
        event.preventDefault()
        setActiveIndex(event.key === 'Home' ? 0 : last)
        return
      case 'Enter':
        // A search box never submits the whole task form.
        event.preventDefault()
        if (listOpen && visible[activeIndex]) pick(visible[activeIndex])
        return
      case 'Tab':
        setOpen(false)
        return
    }
  }

  const describedByIds = [describedBy, load.status === 'ready' && items.length > 0 ? null : statusId]
    .filter(Boolean)
    .join(' ') || undefined

  return (
    <div className="task-evidence-picker" ref={rootRef}>
      <label className="task-modal-label" id={labelId} htmlFor={inputId}>
        Evidence item <span className="task-modal-required" aria-hidden="true">*</span>
      </label>

      {value ? (
        <div
          className="task-evidence-picker-picked"
          role="group"
          aria-labelledby={labelId}
          aria-describedby={describedBy}
        >
          <span className="task-evidence-picker-id">{value.evidenceId}</span>
          {value.title && <span className="task-evidence-picker-title">{value.title}</span>}
          <button
            type="button"
            ref={changeRef}
            className="task-evidence-picker-change"
            onClick={startChange}
            disabled={disabled}
            aria-label="Change evidence item"
          >
            Change
          </button>
        </div>
      ) : (
        <>
          <input
            ref={inputRef}
            id={inputId}
            type="search"
            className="task-evidence-picker-search"
            role="combobox"
            aria-expanded={listOpen}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={listOpen && activeIndex >= 0 ? optionId(activeIndex) : undefined}
            aria-required="true"
            aria-invalid={invalid || undefined}
            aria-describedby={describedByIds}
            autoComplete="off"
            spellCheck={false}
            placeholder="Search by evidence id or title"
            value={query}
            disabled={!searchable}
            onChange={event => {
              setQuery(event.target.value)
              setOpen(true)
              setActiveIndex(-1)
            }}
            onClick={() => setOpen(true)}
            onKeyDown={handleKeyDown}
            onBlur={event => {
              if (!rootRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false)
            }}
          />

          <div className="task-evidence-picker-panel" hidden={!listOpen}>
            <ul className="task-evidence-picker-list" role="listbox" id={listId} aria-labelledby={labelId}>
              {listOpen &&
                visible.map((item, index) => (
                  <li
                    key={item.trackingId}
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === activeIndex}
                    className={`task-evidence-picker-option${index === activeIndex ? ' is-active' : ''}`}
                    // Keep focus in the search box, so the click lands as a pick
                    // rather than a blur that closes the list first.
                    onMouseDown={event => event.preventDefault()}
                    onMouseMove={() => { if (index !== activeIndex) setActiveIndex(index) }}
                    onClick={() => pick(item)}
                  >
                    <span className="task-evidence-picker-id">{item.evidenceId}</span>
                    {item.title && <span className="task-evidence-picker-title">{item.title}</span>}
                  </li>
                ))}
            </ul>
            {listOpen && matches.length === 0 && (
              <p className="task-evidence-picker-note">No evidence items match “{query.trim()}”.</p>
            )}
            {listOpen && hiddenCount > 0 && (
              <p className="task-evidence-picker-note">Keep typing to narrow {hiddenCount} more</p>
            )}
          </div>

          {load.status === 'loading' && (
            <p id={statusId} className="task-evidence-picker-status" role="status">
              Loading evidence items…
            </p>
          )}
          {load.status === 'error' && (
            <div id={statusId} className="task-evidence-picker-error" role="alert">
              <span>
                The evidence items could not be loaded.{load.detail ? ` ${load.detail}` : ''}
              </span>
              <button
                type="button"
                className="task-evidence-picker-retry"
                onClick={() => setAttempt(n => n + 1)}
              >
                Try again
              </button>
            </div>
          )}
          {load.status === 'ready' && items.length === 0 && (
            <p id={statusId} className="task-evidence-picker-status">
              No evidence items are being tracked yet. Track an item in Evidence first.
            </p>
          )}
        </>
      )}
    </div>
  )
}
