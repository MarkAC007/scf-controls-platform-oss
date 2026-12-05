// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A task's checklist steps, inside the Description card under the text (the
 * approved mock-up): a checkbox and the words, a ticked step struck through.
 *
 * Editors and admins tick and untick, add (a field under the list; Enter adds),
 * reword and remove. A viewer sees the steps and their state and nothing to
 * change. With no steps an editor is offered one quiet "Add a step"; a viewer
 * sees nothing.
 *
 * A step is at most 255 characters: longer text is refused with a message
 * beside the field, never cut. A task has at most 50 steps.
 *
 * "2 of 5" says how far the steps have got. It is text, not a control.
 *
 * Focus: after an add it stays in the field for the next step; after a remove
 * it goes to the step that took its place, else the one before, else the field.
 */
import { useEffect, useRef, useState } from 'react'

import {
  TASK_CHECKLIST_MAX,
  TASK_CHECKLIST_TEXT_MAX,
  formatTaskMoment,
} from '../../data/taskModel'
import type { ChecklistItem, TaskChecklistState } from '../../hooks/useTaskChecklist'

export interface TaskChecklistProps {
  /** Used to make the ids on this page unique to the task. */
  taskId: string
  checklist: TaskChecklistState
  canEdit: boolean
}

function tooLongMessage(length: number): string {
  return `A step can be at most ${TASK_CHECKLIST_TEXT_MAX} characters; this one is ${length}.`
}

function tickedBy(item: ChecklistItem): string | undefined {
  if (!item.done) return undefined
  const who = item.done_by_name?.trim()
  const when = item.done_at ? formatTaskMoment(item.done_at) : ''
  if (who && when) return `Ticked by ${who}, ${when}`
  if (who) return `Ticked by ${who}`
  if (when) return `Ticked ${when}`
  return undefined
}

export default function TaskChecklist({ taskId, checklist, canEdit }: TaskChecklistProps) {
  const { items, loaded, loadFailed, error, busy, add, setDone, rename, remove } = checklist

  const [adding, setAdding] = useState(false)
  const [newText, setNewText] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')

  const addRef = useRef<HTMLInputElement>(null)
  const addButtonRef = useRef<HTMLButtonElement>(null)
  const boxRefs = useRef(new Map<string, HTMLElement>())
  // Where focus goes once the list has re-rendered after a remove.
  const [focusAfter, setFocusAfter] = useState<string | 'add' | null>(null)

  // Another task's draft does not follow the pager.
  useEffect(() => {
    setAdding(false)
    setNewText('')
    setEditingId(null)
  }, [taskId])

  useEffect(() => {
    if (focusAfter === null) return
    if (focusAfter === 'add') (addRef.current ?? addButtonRef.current)?.focus()
    else boxRefs.current.get(focusAfter)?.focus()
    setFocusAfter(null)
  }, [focusAfter, items])

  if (!loaded) return null
  if (loadFailed) {
    return (
      <p className="task-detail-empty task-checklist-note" role="status">
        The checklist could not be loaded.
      </p>
    )
  }

  const total = items.length
  const done = items.filter(item => item.done).length
  const full = total >= TASK_CHECKLIST_MAX
  if (total === 0 && !canEdit) return null

  const ids = {
    heading: `task-checklist-heading-${taskId}`,
    add: `task-checklist-add-${taskId}`,
    addHint: `task-checklist-add-hint-${taskId}`,
    edit: `task-checklist-edit-${taskId}`,
    editHint: `task-checklist-edit-hint-${taskId}`,
  }

  const newLength = newText.trim().length
  const newTooLong = newLength > TASK_CHECKLIST_TEXT_MAX
  const editLength = editText.trim().length
  const editTooLong = editLength > TASK_CHECKLIST_TEXT_MAX

  const submitNew = async () => {
    const text = newText.trim()
    if (!text || newTooLong || busy || full) return
    if (await add(text)) {
      setNewText('')
      addRef.current?.focus()
    }
  }

  const startEdit = (item: ChecklistItem) => {
    checklist.clearError()
    setEditingId(item.id)
    setEditText(item.text)
  }

  const cancelEdit = (item: ChecklistItem) => {
    setEditingId(null)
    setFocusAfter(item.id)
  }

  const submitEdit = async (item: ChecklistItem) => {
    const text = editText.trim()
    if (!text || editTooLong || busy) return
    if (text === item.text) {
      cancelEdit(item)
      return
    }
    if (await rename(item, text)) {
      setEditingId(null)
      setFocusAfter(item.id)
    }
  }

  const removeStep = async (item: ChecklistItem) => {
    const index = items.findIndex(row => row.id === item.id)
    const next = items[index + 1] ?? items[index - 1]
    if (await remove(item)) setFocusAfter(next ? next.id : 'add')
  }

  const openAdd = () => {
    checklist.clearError()
    setAdding(true)
    setFocusAfter('add')
  }

  const showAddField = canEdit && !full && (total > 0 || adding)

  return (
    <div className="task-checklist">
      {total > 0 && (
        <div className="task-checklist-head">
          <h3 className="task-checklist-title" id={ids.heading}>Checklist</h3>
          <span className="task-checklist-count">{done} of {total}</span>
        </div>
      )}

      {total > 0 && (
        <ul className="task-checklist-list" aria-labelledby={ids.heading}>
          {items.map(item => {
            const boxId = `task-checklist-step-${item.id}`
            const note = tickedBy(item)
            if (editingId === item.id) {
              return (
                <li key={item.id} className="task-checklist-item task-checklist-item--editing">
                  <label className="tasks-sr-only" htmlFor={ids.edit}>Step text</label>
                  <input
                    id={ids.edit}
                    className="task-detail-input task-checklist-input"
                    value={editText}
                    onChange={e => setEditText(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') { e.preventDefault(); void submitEdit(item) }
                      else if (e.key === 'Escape') { e.stopPropagation(); cancelEdit(item) }
                    }}
                    aria-invalid={editTooLong ? true : undefined}
                    aria-describedby={editTooLong ? ids.editHint : undefined}
                    autoFocus
                  />
                  <div className="task-checklist-edit-actions">
                    <button
                      type="button"
                      className="btn-primary task-checklist-save"
                      onClick={() => void submitEdit(item)}
                      disabled={busy || !editLength || editTooLong}
                    >
                      {busy ? 'Saving…' : 'Save'}
                    </button>
                    <button type="button" className="btn-secondary" onClick={() => cancelEdit(item)} disabled={busy}>
                      Cancel
                    </button>
                  </div>
                  {editTooLong && (
                    <p className="task-detail-field-error task-checklist-hint" id={ids.editHint} aria-live="polite">
                      {tooLongMessage(editLength)}
                    </p>
                  )}
                </li>
              )
            }
            return (
              <li
                key={item.id}
                className={`task-checklist-item${item.done ? ' task-checklist-item--done' : ''}`}
                title={note}
              >
                {canEdit ? (
                  <>
                    <input
                      ref={el => { if (el) boxRefs.current.set(item.id, el); else boxRefs.current.delete(item.id) }}
                      type="checkbox"
                      id={boxId}
                      className="task-checklist-box"
                      checked={item.done}
                      onChange={e => void setDone(item, e.target.checked)}
                    />
                    <label className="task-checklist-text" htmlFor={boxId}>{item.text}</label>
                    <span className="task-checklist-row-actions">
                      <button
                        type="button"
                        className="task-checklist-icon-btn"
                        onClick={() => startEdit(item)}
                        disabled={busy}
                        aria-label={`Edit step: ${item.text}`}
                        title="Edit step"
                      >
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                          <path d="M8.2 1.8l2 2-6 6-2.6.6.6-2.6 6-6z" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="task-checklist-icon-btn task-checklist-icon-btn--remove"
                        onClick={() => void removeStep(item)}
                        disabled={busy}
                        aria-label={`Remove step: ${item.text}`}
                        title="Remove step"
                      >
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                          <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                        </svg>
                      </button>
                    </span>
                  </>
                ) : (
                  <>
                    <span className={`task-checklist-mark${item.done ? ' task-checklist-mark--done' : ''}`} aria-hidden="true">
                      {item.done && (
                        <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                          <path d="M2 5.2l2 2 4-4.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      )}
                    </span>
                    <span className="task-checklist-text">
                      <span className="tasks-sr-only">{item.done ? 'Done: ' : 'Not done: '}</span>
                      {item.text}
                    </span>
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {canEdit && total === 0 && !adding && (
        <button ref={addButtonRef} type="button" className="task-detail-edit-btn task-checklist-start" onClick={openAdd}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M6 2v8M2 6h8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
          Add a checklist step
        </button>
      )}

      {showAddField && (
        <div className="task-checklist-add">
          <label className="tasks-sr-only" htmlFor={ids.add}>Add a step</label>
          <input
            ref={addRef}
            id={ids.add}
            className="task-detail-input task-checklist-input"
            value={newText}
            placeholder="Add a step and press Enter"
            onChange={e => { setNewText(e.target.value); if (error) checklist.clearError() }}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); void submitNew() }
              else if (e.key === 'Escape' && total === 0 && !newText) {
                e.stopPropagation()
                setAdding(false)
                setFocusAfter('add')
              }
            }}
            aria-invalid={newTooLong ? true : undefined}
            aria-describedby={newTooLong ? ids.addHint : undefined}
          />
          {newTooLong && (
            <p className="task-detail-field-error task-checklist-hint" id={ids.addHint} aria-live="polite">
              {tooLongMessage(newLength)}
            </p>
          )}
        </div>
      )}

      {canEdit && full && (
        <p className="task-detail-empty task-checklist-note">
          This task has {TASK_CHECKLIST_MAX} steps, the most it can have. Remove one to add another.
        </p>
      )}

      {error && <p className="task-detail-field-error" role="alert">{error}</p>}
    </div>
  )
}
