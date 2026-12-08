// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Sign-off in the reader (#1404, #1405).
 *
 * The reader used to move a document with one button per legal transition, and
 * nothing stopped the person who wrote a policy from approving and publishing
 * it. The rules now live on the server (services/doc_gen/signoff.py) and the
 * detail response says what the signed-in user may do next
 * (`available_actions`); these components only ask and render.
 *
 * - `LifecycleActions` sits in the reader's action group: Edit (with the
 *   "Start a new draft" confirmation on approved and published documents),
 *   Request approval, and Publish.
 * - `ReviewBanner` is the in-review line: the named approver gets the request
 *   with Request changes and Approve and sign; the requester gets Withdraw.
 * - `VersionSwitch` chooses between the live publication and the draft while
 *   a published document is being reworked.
 * - `SignoffBlock` is the Prepared / Approved / Published record at the foot of
 *   the contents rail.
 */
import { useId, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'react-hot-toast'
import {
  approveDocument,
  publishDocument,
  requestApproval,
  requestChanges,
  withdrawApproval,
  type DocumentDetail,
  type LifecycleStepResult,
  type SignoffRecord,
} from '../../data/documentsApi'
import { useDialogFocus } from '../../hooks/useDialogFocus'
import { useModalDismiss } from '../../hooks/useModalDismiss'

/** "4 Dec 10:12" — the form the sign-off record uses everywhere. */
export function signoffWhen(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  const day = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return `${day} ${time}`
}

/** "3f9a…c21": enough of a sha256 to compare by eye. */
export function shortSha(sha: string | null | undefined): string {
  if (!sha) return ''
  return `${sha.slice(0, 4)}…${sha.slice(-3)}`
}

function roleLabel(role: string | null | undefined): string {
  if (!role) return ''
  return role.charAt(0).toUpperCase() + role.slice(1)
}

// ─── Shared plumbing ─────────────────────────────────────────────────────

function useSignoffStep(organizationId: string, documentId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (run: () => Promise<LifecycleStepResult>) => run(),
    onSuccess: () => {
      for (const key of ['document', 'document-preview', 'document-history', 'publication-preview']) {
        queryClient.invalidateQueries({ queryKey: [key, organizationId, documentId] })
      }
      queryClient.invalidateQueries({ queryKey: ['documents', organizationId] })
    },
    onError: (error: Error) => toast.error(error.message),
  })
}

interface DialogProps {
  title: string
  onClose: () => void
  children: ReactNode
  actions: ReactNode
  wide?: boolean
}

/** The app's modal shell (ConfirmDialog's look), with room for a form. */
function SignoffDialog({ title, onClose, children, actions, wide }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useModalDismiss(true, onClose)
  useDialogFocus(ref)
  const pressedOnBackdrop = useRef(false)
  return (
    <div
      className="modal-overlay confirm-dialog-overlay"
      onMouseDown={(e) => {
        pressedOnBackdrop.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (pressedOnBackdrop.current && e.target === e.currentTarget) onClose()
        pressedOnBackdrop.current = false
      }}
    >
      <div
        ref={ref}
        className={`modal-content confirm-dialog signoff-dialog${wide ? ' is-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <h2 id={titleId} className="confirm-dialog-title">
          {title}
        </h2>
        <div className="signoff-dialog-body">{children}</div>
        <div className="confirm-dialog-actions">{actions}</div>
      </div>
    </div>
  )
}

// ─── Action group ────────────────────────────────────────────────────────

interface ActionsProps {
  organizationId: string
  doc: DocumentDetail
  onEdit: () => void
}

export default function LifecycleActions({ organizationId, doc, onEdit }: ActionsProps) {
  const actions = doc.available_actions
  const step = useSignoffStep(organizationId, doc.id)
  const [dialog, setDialog] = useState<null | 'request' | 'edit' | 'publish'>(null)
  const status = doc.lifecycle_status
  const live = doc.live_publication ?? null
  const next = doc.next_version_label ?? ''

  // An older backend has no available_actions: keep the old rule (published is read-only).
  const canEdit = actions ? actions.can_edit : status !== 'published'
  const editReason = actions?.edit_blocked_reason ?? undefined

  function edit() {
    if (status === 'approved' || status === 'published') setDialog('edit')
    else onEdit()
  }

  return (
    <>
      <button
        type="button"
        className="btn-primary"
        disabled={!canEdit}
        title={canEdit ? undefined : editReason}
        onClick={edit}
      >
        Edit
      </button>
      {actions?.can_request_approval && (
        <button type="button" className="btn-secondary" onClick={() => setDialog('request')}>
          Request approval
        </button>
      )}
      {status === 'approved' && actions && (
        <button
          type="button"
          className="btn-secondary"
          disabled={!actions.can_publish || step.isPending}
          title={actions.publish_blocked_reason ?? 'Any admin except the author'}
          onClick={() => setDialog('publish')}
        >
          Publish
        </button>
      )}

      {dialog === 'request' && (
        <RequestApprovalDialog
          doc={doc}
          pending={step.isPending}
          onClose={() => setDialog(null)}
          onSend={(ids, note) =>
            step.mutate(() => requestApproval(organizationId, doc.id, ids, note), {
              onSuccess: () => {
                setDialog(null)
                toast.success('Approval requested')
              },
            })
          }
        />
      )}

      {dialog === 'edit' && (
        <SignoffDialog
          title={`Start a new draft of the ${doc.title}?`}
          onClose={() => setDialog(null)}
          actions={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-autofocus
                onClick={() => {
                  setDialog(null)
                  onEdit()
                }}
              >
                Start draft v{next}
              </button>
            </>
          }
        >
          <ul className="signoff-bullets">
            {live ? (
              <li>
                v{live.label} stays published. Readers, exports, auditors and linked evidence keep
                getting v{live.label}.
              </li>
            ) : (
              <li>The approval of this version is void once you save a change.</li>
            )}
            <li>Your changes go into draft v{next}, which only editors and approvers see.</li>
            <li>
              v{next} {live ? `replaces v${live.label}` : 'is published'} only after it is
              approved, signed and published.
            </li>
          </ul>
        </SignoffDialog>
      )}

      {dialog === 'publish' && (
        <SignoffDialog
          title={`Publish v${next}?`}
          onClose={() => setDialog(null)}
          actions={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-autofocus
                disabled={step.isPending}
                onClick={() =>
                  step.mutate(() => publishDocument(organizationId, doc.id), {
                    onSuccess: (r) => {
                      setDialog(null)
                      toast.success(`Published v${r.version_label ?? next}`)
                    },
                  })
                }
              >
                Publish
              </button>
            </>
          }
        >
          <p className="confirm-dialog-message">
            {live
              ? `v${next} replaces v${live.label} for readers, exports, auditors and linked evidence.`
              : `v${next} becomes the version readers, exports, auditors and linked evidence get.`}
          </p>
        </SignoffDialog>
      )}
    </>
  )
}

// ─── Request approval ────────────────────────────────────────────────────

function RequestApprovalDialog({
  doc,
  pending,
  onClose,
  onSend,
}: {
  doc: DocumentDetail
  pending: boolean
  onClose: () => void
  onSend: (approverIds: string[], note: string) => void
}) {
  const candidates = doc.approver_candidates ?? []
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set(candidates.filter((c) => c.eligible && !c.is_you).map((c) => c.user_id)),
  )
  const [note, setNote] = useState('')
  const noteId = useId()

  function toggle(id: string) {
    setChosen((prev) => {
      const nextSet = new Set(prev)
      if (nextSet.has(id)) nextSet.delete(id)
      else nextSet.add(id)
      return nextSet
    })
  }

  return (
    <SignoffDialog
      title={`Request approval of v${doc.next_version_label ?? ''}`}
      onClose={onClose}
      wide
      actions={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={chosen.size === 0 || pending}
            onClick={() => onSend([...chosen], note.trim())}
          >
            Send request
          </button>
        </>
      }
    >
      <p className="confirm-dialog-message">
        The approver signs this version.
        {doc.available_actions?.allow_self_approval
          ? ' Your organisation allows self-approval, so you may name yourself.'
          : ' You prepared it, so you cannot approve it unless your organisation allows self-approval.'}
      </p>
      <fieldset className="signoff-approvers">
        <legend>Approvers (admins)</legend>
        {candidates.length === 0 && (
          <p className="signoff-muted">This organisation has no admins to ask.</p>
        )}
        {candidates.map((c) => (
          <label key={c.user_id} className={`signoff-approver${c.eligible ? '' : ' is-disabled'}`}>
            <input
              type="checkbox"
              checked={chosen.has(c.user_id)}
              disabled={!c.eligible}
              onChange={() => toggle(c.user_id)}
            />
            <span>{c.name}</span>
            {!c.eligible && (
              <span className="signoff-muted">
                {c.is_you ? '(you prepared it)' : '(edited this document)'}
              </span>
            )}
          </label>
        ))}
      </fieldset>
      <div className="confirm-dialog-reason">
        <label htmlFor={noteId}>Note to approver</label>
        <textarea
          id={noteId}
          rows={3}
          value={note}
          maxLength={4000}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
      <p className="signoff-muted">
        Sending moves it to In review and notifies each approver. The document is locked for edits
        while the request is open; withdrawing it returns it to Draft.
      </p>
    </SignoffDialog>
  )
}

// ─── In-review banner ────────────────────────────────────────────────────

export function ReviewBanner({ organizationId, doc }: { organizationId: string; doc: DocumentDetail }) {
  const step = useSignoffStep(organizationId, doc.id)
  const [dialog, setDialog] = useState<null | 'changes' | 'sign'>(null)
  const [reason, setReason] = useState('')
  const [attested, setAttested] = useState(false)
  const [name, setName] = useState('')
  const reasonId = useId()
  const nameId = useId()
  const req = doc.approval_request
  const actions = doc.available_actions
  if (doc.lifecycle_status !== 'in_review' || !actions) return null

  const approver = actions.can_approve || actions.can_request_changes || !!actions.approve_blocked_reason
  const who = req?.requested_by_name ?? req?.requested_by_email ?? 'Someone'
  const when = req?.created_at ? new Date(req.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : ''
  const label = doc.next_version_label ?? ''

  let line: ReactNode
  if (approver && req) {
    line = (
      <>
        <strong>{who} asked you to approve this</strong>
        {when && `, ${when}`}.{req.note && <em className="signoff-note"> “{req.note}”</em>}
      </>
    )
  } else if (req) {
    const names = req.approvers.map((a) => a.name ?? a.email).join(', ')
    line = (
      <>
        <strong>In review.</strong> Waiting for {names || 'an approver'}
        {actions.can_withdraw ? '. Edits are locked until it is approved or you withdraw the request.' : '.'}
      </>
    )
  } else {
    line = <><strong>In review.</strong> No approval request is open for this document.</>
  }

  return (
    <div className="signoff-banner" role="status">
      <p className="signoff-banner-text">{line}</p>
      <div className="signoff-banner-actions">
        {actions.can_withdraw && (
          <button
            type="button"
            className="btn-secondary"
            disabled={step.isPending}
            onClick={() =>
              step.mutate(() => withdrawApproval(organizationId, doc.id), {
                onSuccess: () => toast.success('Request withdrawn; the document is a draft again'),
              })
            }
          >
            Withdraw request
          </button>
        )}
        {actions.can_request_changes && (
          <button type="button" className="btn-secondary" onClick={() => setDialog('changes')}>
            Request changes
          </button>
        )}
        {(actions.can_approve || actions.approve_blocked_reason) && (
          <button
            type="button"
            className="btn-primary"
            disabled={!actions.can_approve}
            title={actions.approve_blocked_reason ?? undefined}
            onClick={() => setDialog('sign')}
          >
            Approve and sign
          </button>
        )}
      </div>

      {dialog === 'changes' && (
        <SignoffDialog
          title="Request changes"
          onClose={() => setDialog(null)}
          actions={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!reason.trim() || step.isPending}
                onClick={() =>
                  step.mutate(() => requestChanges(organizationId, doc.id, reason.trim()), {
                    onSuccess: () => {
                      setDialog(null)
                      toast.success('Sent back to draft')
                    },
                  })
                }
              >
                Send back
              </button>
            </>
          }
        >
          <p className="confirm-dialog-message">
            It returns to Draft and {who} sees your reason.
          </p>
          <div className="confirm-dialog-reason">
            <label htmlFor={reasonId}>What needs to change</label>
            <textarea
              id={reasonId}
              rows={3}
              data-autofocus
              value={reason}
              maxLength={4000}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        </SignoffDialog>
      )}

      {dialog === 'sign' && (
        <SignoffDialog
          title={`Sign version ${label}`}
          onClose={() => setDialog(null)}
          actions={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!attested || !name.trim() || step.isPending}
                onClick={() =>
                  step.mutate(() => approveDocument(organizationId, doc.id, name.trim()), {
                    onSuccess: () => {
                      setDialog(null)
                      toast.success(`Approved and signed v${label}`)
                    },
                  })
                }
              >
                Sign and approve
              </button>
            </>
          }
        >
          <label className="signoff-attest">
            <input type="checkbox" checked={attested} onChange={(e) => setAttested(e.target.checked)} />
            <span>I have read this version and approve it as the organisation's procedure.</span>
          </label>
          <div className="confirm-dialog-reason">
            <label htmlFor={nameId}>Type your full name to sign</label>
            <input
              id={nameId}
              type="text"
              autoComplete="name"
              data-autofocus
              value={name}
              maxLength={255}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <p className="signoff-muted">
            Recorded with your account, role, the time and a fingerprint of the text you approved
            {doc.content_sha256 && (
              <>
                {' '}(<code className="signoff-sha">sha256 {shortSha(doc.content_sha256)}</code>)
              </>
            )}
            . Any later edit voids the signature.
          </p>
          {actions.you_prepared && actions.allow_self_approval && (
            <p className="signoff-muted">You prepared this version, so it will be recorded as self-approved.</p>
          )}
        </SignoffDialog>
      )}
    </div>
  )
}

// ─── Published | Draft switch ────────────────────────────────────────────

export type ReaderView = 'draft' | 'published'

export function VersionSwitch({
  doc,
  view,
  onChange,
}: {
  doc: DocumentDetail
  view: ReaderView
  onChange: (view: ReaderView) => void
}) {
  const live = doc.live_publication
  if (!live || doc.lifecycle_status === 'published') return null
  if (doc.showing_publication) {
    return <span className="signoff-switch-note">Published v{live.label}</span>
  }
  const changed = doc.changed_since_publication ?? 0
  return (
    <span className="signoff-switch-wrap">
      <span className="signoff-switch" role="group" aria-label="Which version to show">
        <button
          type="button"
          className={view === 'published' ? 'is-active' : ''}
          aria-pressed={view === 'published'}
          onClick={() => onChange('published')}
        >
          Published v{live.label}
        </button>
        <button
          type="button"
          className={view === 'draft' ? 'is-active' : ''}
          aria-pressed={view === 'draft'}
          onClick={() => onChange('draft')}
        >
          Draft v{doc.next_version_label}
          {changed > 0 && ` · ${changed} section${changed === 1 ? '' : 's'} changed`}
        </button>
      </span>
      <span className="signoff-muted">Viewers see only Published v{live.label}.</span>
    </span>
  )
}

// ─── Sign-off record ─────────────────────────────────────────────────────

/**
 * The record for what is on screen: the live publication's when the reader is
 * showing it, otherwise the document's own (approved or published).
 */
export function SignoffBlock({ doc, view }: { doc: DocumentDetail; view: ReaderView }) {
  const pub = doc.live_publication
  let record: SignoffRecord | null | undefined = doc.signoff
  if (pub && (view === 'published' || doc.showing_publication)) {
    record = {
      prepared: pub.prepared_by_email
        ? { name: pub.prepared_by_name, email: pub.prepared_by_email, at: null }
        : null,
      approved: pub.approved_by_email || pub.signature_name
        ? {
            name: pub.approved_by_name,
            email: pub.approved_by_email,
            role: null,
            at: pub.approved_at,
            signature_name: pub.signature_name,
            content_sha256: pub.content_sha256,
            self_approved: pub.self_approved,
          }
        : null,
      published: {
        name: pub.published_by_name,
        email: pub.published_by_email,
        at: pub.published_at,
        label: pub.label,
        self_approved: pub.self_approved,
      },
    }
  }
  if (!record || (!record.prepared && !record.approved && !record.published)) return null
  const { prepared, approved, published } = record
  return (
    <div className="signoff-block">
      <h3>Sign-off</h3>
      <dl>
        {prepared && (
          <>
            <dt>Prepared</dt>
            <dd>
              {prepared.name ?? prepared.email}
              {prepared.at && <span className="signoff-muted"> · {signoffWhen(prepared.at)}</span>}
            </dd>
          </>
        )}
        {approved && (
          <>
            <dt>Approved</dt>
            <dd>
              {approved.name ?? approved.email}
              {approved.role && `, ${roleLabel(approved.role)}`}
              {approved.at && <span className="signoff-muted"> · {signoffWhen(approved.at)}</span>}
              {approved.self_approved && <span className="signoff-self">Self-approved</span>}
              {approved.signature_name && (
                <span className="signoff-sig">
                  Signed “{approved.signature_name}”
                  {approved.content_sha256 && (
                    <>
                      {' · '}
                      <code className="signoff-sha" title={approved.content_sha256}>
                        text sha256 {shortSha(approved.content_sha256)}
                      </code>
                    </>
                  )}
                </span>
              )}
            </dd>
          </>
        )}
        {published && (
          <>
            <dt>Published</dt>
            <dd>
              {published.name ?? published.email}
              {published.at && <span className="signoff-muted"> · {signoffWhen(published.at)}</span>}
              <span className="signoff-muted"> · v{published.label}</span>
            </dd>
          </>
        )}
      </dl>
    </div>
  )
}
