// SPDX-License-Identifier: AGPL-3.0-only
/** Name a view, share it with the organisation, or delete it. */
import { useRef, useState, type FormEvent } from 'react'
import { useFocusTrap } from '../../../hooks/useFocusTrap'
import { useModalDismiss } from '../../../hooks/useModalDismiss'

export interface CanvasSaveDialogProps {
  /** 'create' saves a new view; 'edit' renames or re-shares the active one. */
  kind: 'create' | 'edit'
  initialName: string
  initialShared: boolean
  /** Sharing needs edit rights; without them the tick box is not offered. */
  canShare: boolean
  /** A shared view's name changes for everybody: that needs edit rights. */
  nameLocked?: boolean
  /** Only the person who saved a shared view can make it private again. */
  shareLocked?: boolean
  canDelete: boolean
  busy: boolean
  onCancel: () => void
  onSubmit: (name: string, shared: boolean) => void
  onDelete?: () => void
}

export default function CanvasSaveDialog({
  kind,
  initialName,
  initialShared,
  canShare,
  nameLocked = false,
  shareLocked = false,
  canDelete,
  busy,
  onCancel,
  onSubmit,
  onDelete,
}: CanvasSaveDialogProps) {
  const ref = useRef<HTMLFormElement>(null)
  const [name, setName] = useState(initialName)
  const [shared, setShared] = useState(initialShared)
  const [confirmDelete, setConfirmDelete] = useState(false)
  useFocusTrap(ref, true)
  useModalDismiss(true, onCancel)
  const trimmed = name.trim()

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!trimmed || busy) return
    onSubmit(trimmed, canShare ? shared : false)
  }

  return (
    <div className="canvas-dialog-scrim" onClick={(event) => { if (event.target === event.currentTarget) onCancel() }}>
      <form
        ref={ref}
        className="canvas-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="canvas-dialog-title"
        tabIndex={-1}
        onSubmit={submit}
      >
        <h3 id="canvas-dialog-title">{kind === 'create' ? 'Save as new view' : 'Edit view'}</h3>
        <label className="canvas-field">
          <span>Name</span>
          <input
            type="text"
            value={name}
            maxLength={120}
            required
            autoFocus={!nameLocked}
            disabled={nameLocked}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        {canShare && (
          <label className="canvas-check">
            <input type="checkbox" checked={shared} disabled={shareLocked} onChange={(event) => setShared(event.target.checked)} />
            <span>
              Share with the organisation
              <small>
                {shareLocked
                  ? 'Only the person who saved this view can make it private. An administrator can delete it.'
                  : 'Everyone in the organisation sees it in their views. Only you, or an administrator, can change it.'}
              </small>
            </span>
          </label>
        )}
        <div className="canvas-dialog-foot">
          {kind === 'edit' && canDelete && onDelete && (
            confirmDelete ? (
              <button type="button" className="canvas-btn danger" disabled={busy} onClick={onDelete}>Delete for good</button>
            ) : (
              <button type="button" className="canvas-btn ghost" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete view</button>
            )
          )}
          <span className="canvas-spacer" />
          <button type="button" className="canvas-btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className="canvas-btn primary" disabled={!trimmed || busy}>
            {kind === 'create' ? 'Save view' : 'Save changes'}
          </button>
        </div>
      </form>
    </div>
  )
}
