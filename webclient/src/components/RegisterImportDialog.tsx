// SPDX-License-Identifier: AGPL-3.0-only
/**
 * RegisterImportDialog: choose a spreadsheet, see what it would do, then
 * import it or walk away.
 *
 * Choosing a file previews it. The preview writes nothing and returns a
 * fingerprint, which the confirm call sends back with the same file, so the
 * server writes what is on this screen or refuses. When it refuses, the
 * preview is dropped and the main button previews again.
 *
 * Mounted only while open.
 */
import { useId, useRef, useState, type ChangeEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'react-hot-toast'

import {
  downloadRegister,
  importRegister,
  previewRegisterImport,
  type RegisterImportPreview,
  type RegisterImportRow,
  type RegisterKey,
} from '../data/apiClient'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useModalDismiss } from '../hooks/useModalDismiss'

/** What a person calls the register, and one record in it. */
export const REGISTER_WORDS: Record<RegisterKey, { all: string; one: string }> = {
  risks: { all: 'risks', one: 'Risk' },
  vendors: { all: 'vendors', one: 'Vendor' },
  'control-owners': { all: 'control owners', one: 'Control' },
}

interface RegisterImportDialogProps {
  organizationId: string
  register: RegisterKey
  onClose: () => void
  onImported: () => void
}

const rowCount = (count: number) => `${count.toLocaleString()} ${count === 1 ? 'row' : 'rows'}`

/** A browser reports a file saved again since it was chosen as a failed fetch. */
function messageFrom(err: unknown): string {
  if (err instanceof TypeError || !(err instanceof Error)) {
    return 'The file could not be sent. If you have saved it since you chose it, choose it again.'
  }
  return err.message
}

/** One line per field, in one text node: a large import stays cheap to draw. */
function changeText(row: RegisterImportRow): string {
  return row.changes
    .map(({ field, old, new: next }) =>
      row.outcome === 'new' ? `${field}: ${next || '(blank)'}` : `${field}: ${old || '(blank)'} → ${next || '(blank)'}`
    )
    .join('\n')
}

export default function RegisterImportDialog({
  organizationId,
  register,
  onClose,
  onImported,
}: RegisterImportDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const fileId = useId()
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<RegisterImportPreview | null>(null)
  const [busy, setBusy] = useState<'preview' | 'import' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const words = REGISTER_WORDS[register]

  // An import in flight holds the dialog open, so its outcome is always seen.
  const close = () => {
    if (busy !== 'import') onClose()
  }
  useModalDismiss(true, close)
  useDialogFocus(dialogRef)

  const runPreview = async (chosen: File) => {
    setBusy('preview')
    setError(null)
    setPreview(null)
    try {
      setPreview(await previewRegisterImport(organizationId, register, chosen))
    } catch (err) {
      setError(messageFrom(err))
    } finally {
      setBusy(null)
    }
  }

  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0]
    if (!chosen) return
    setFile(chosen)
    void runPreview(chosen)
  }

  const runImport = async () => {
    if (!file || !preview) return
    setBusy('import')
    setError(null)
    try {
      const { totals } = await importRegister(organizationId, register, file, preview.fingerprint)
      const refused = totals.refused ? `, ${totals.refused.toLocaleString()} refused` : ''
      toast.success(
        `Import finished: ${totals.new.toLocaleString()} new, ${totals.changed.toLocaleString()} changed${refused}`
      )
      onClose()
      onImported()
    } catch (err) {
      setError(messageFrom(err))
      setPreview(null)
      setBusy(null)
    }
  }

  const fetchTemplate = async () => {
    setError(null)
    try {
      await downloadRegister(organizationId, register, true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not download the template')
    }
  }

  // A click lands on the common ancestor of press and release, so a drag out of
  // the dialog must not count as a click on the backdrop (as in ConfirmDialog).
  const pressedOnBackdrop = useRef(false)
  const onBackdropClick = (event: MouseEvent) => {
    if (pressedOnBackdrop.current && event.target === event.currentTarget) close()
  }

  const refused = preview?.rows.filter((row) => row.outcome === 'refused') ?? []
  const written = preview?.rows.filter((row) => row.outcome === 'new' || row.outcome === 'changed') ?? []

  // On <body>: the buttons sit in toolbars that a phone layout can clip or stack.
  return createPortal(
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        pressedOnBackdrop.current = event.target === event.currentTarget
      }}
      onClick={onBackdropClick}
    >
      <div
        ref={dialogRef}
        className="evidence-preview-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="modal-header">
          <h2 id={titleId}>Import {words.all}</h2>
          <button type="button" className="modal-close" onClick={close} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="evidence-preview-scroll">
          <div className="modal-body">
            <p className="modal-description">
              Choose an .xlsx or .csv file with the same headings as the export. You will see what it would change before
              anything is saved. Records that are not in the file stay as they are.
            </p>
            <div className="form-group">
              <label htmlFor={fileId}>Spreadsheet</label>
              <input
                id={fileId}
                type="file"
                accept=".xlsx,.csv"
                disabled={busy !== null}
                // Cleared first, so choosing the same file after editing it counts as a change.
                onClick={(event) => {
                  event.currentTarget.value = ''
                }}
                onChange={chooseFile}
                data-autofocus
              />
            </div>
            <div className="form-group">
              <button type="button" className="btn-outline btn-sm" onClick={() => void fetchTemplate()}>
                Download empty template
              </button>
            </div>

            {error && (
              <div className="error-message" role="alert">
                {error}
              </div>
            )}
            <div role="status">
              {busy === 'preview' && <p>Reading {file?.name}…</p>}
              {preview && (
                <p>
                  <strong>{file?.name}</strong>: {rowCount(preview.totals.rows)}.{' '}
                  {preview.totals.new.toLocaleString()} new, {preview.totals.changed.toLocaleString()} changed,{' '}
                  {preview.totals.unchanged.toLocaleString()} unchanged, {preview.totals.refused.toLocaleString()}{' '}
                  refused.
                </p>
              )}
            </div>

            {refused.length > 0 && (
              <section>
                <h3>Refused: these rows will not be imported</h3>
                <table className="evidence-preview-table">
                  <thead>
                    <tr>
                      <th scope="col">Row</th>
                      <th scope="col">{words.one}</th>
                      <th scope="col">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {refused.map((row) => (
                      <tr key={row.row}>
                        <td>{row.row}</td>
                        <td>{row.key}</td>
                        <td>{row.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {written.length > 0 && (
              <section>
                <h3>What will change</h3>
                <table className="evidence-preview-table">
                  <thead>
                    <tr>
                      <th scope="col">Row</th>
                      <th scope="col">{words.one}</th>
                      <th scope="col">Outcome</th>
                      <th scope="col">Fields</th>
                    </tr>
                  </thead>
                  <tbody>
                    {written.map((row) => (
                      <tr key={row.row}>
                        <td>{row.row}</td>
                        <td>{row.key}</td>
                        <td>{row.outcome === 'new' ? 'New' : 'Changed'}</td>
                        <td>{changeText(row)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}
            {preview && written.length === 0 && <p>There is nothing to import from this file.</p>}
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={close} disabled={busy === 'import'}>
            Cancel
          </button>
          {preview ? (
            <button
              type="button"
              className="btn-primary"
              onClick={() => void runImport()}
              disabled={busy !== null || written.length === 0}
            >
              {busy === 'import' ? 'Importing…' : `Import ${rowCount(written.length)}`}
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary"
              onClick={() => file && void runPreview(file)}
              disabled={!file || busy !== null}
            >
              Preview
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
