// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useState } from 'react'

import {
  listEvidenceFilesAwaitingReview,
  type EvidenceFileAwaitingReview,
} from '../../data/apiClient'
import { interactiveRowProps } from '../../data/interactiveRow'
import { userLabel } from '../../data/userDisplay'
import { useIsOrgEditor } from '../../hooks/useHasOrgRole'

/**
 * Evidence files no person has reviewed yet, newest first (#1498).
 *
 * Not the "Awaiting confirmation" card beside it: that one lists AI verdicts
 * and is empty when AI assessment is off. This one lists files, whoever or
 * whatever has read them, and the server decides which are waiting.
 *
 * Read-only. A row opens the evidence item, which is where the review is done.
 * Shown only to people who may review.
 */

interface FilesAwaitingReviewProps {
  orgId: string
  onOpenEvidence?: (evidenceId: string) => void
}

const PAGE_SIZE = 10

export function FilesAwaitingReview(props: FilesAwaitingReviewProps) {
  const canReview = useIsOrgEditor(props.orgId)
  return canReview ? <WaitingList {...props} /> : null
}

function WaitingList({ orgId, onOpenEvidence }: FilesAwaitingReviewProps) {
  const [files, setFiles] = useState<EvidenceFileAwaitingReview[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (offset: number) => {
    setLoading(true)
    setError(null)
    try {
      const page = await listEvidenceFilesAwaitingReview(orgId, { limit: PAGE_SIZE, offset })
      setTotal(page.total)
      // A file that arrived since the first page pushes a row we already have
      // on to the next one.
      setFiles(shown => offset === 0
        ? page.files
        : [...shown, ...page.files.filter(f => !shown.some(s => s.id === f.id))])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the files awaiting review.')
    } finally {
      setLoading(false)
    }
  }, [orgId])

  useEffect(() => {
    void load(0)
  }, [load])

  return (
    <section className="edt-stale-section" aria-labelledby="files-awaiting-review-title" data-testid="files-awaiting-review">
      <h3 className="edt-section-title" id="files-awaiting-review-title">
        Files awaiting review{total > 0 ? ` (${total})` : ''}
      </h3>
      {error && <p className="form-hint" role="alert">{error}</p>}
      {loading && files.length === 0 && <p className="form-hint">Loading files…</p>}
      {!loading && !error && files.length === 0 && (
        <p className="form-hint">No files are waiting for a person to review them.</p>
      )}
      <div className="edt-stale-list">
        {files.map(file => (
          <div
            key={file.id}
            className={`edt-stale-item${onOpenEvidence ? ' cursor-pointer' : ''}`}
            {...interactiveRowProps(onOpenEvidence && (() => onOpenEvidence(file.evidence_id)))}
          >
            <span className="edt-stale-id">{file.evidence_id}</span>
            <span className="edt-stale-name" title={file.filename}>{file.filename}</span>
            <span className="edt-stale-age" title={new Date(file.uploaded_at).toLocaleString()}>
              {file.uploaded_by ? `${userLabel(file.uploaded_by)} · ` : ''}
              {new Date(file.uploaded_at).toLocaleDateString()}
            </span>
          </div>
        ))}
      </div>
      {files.length > 0 && files.length < total && (
        <button
          type="button"
          className="btn-secondary"
          disabled={loading}
          onClick={() => void load(files.length)}
        >
          {loading ? 'Loading…' : 'Show more'}
        </button>
      )}
    </section>
  )
}
