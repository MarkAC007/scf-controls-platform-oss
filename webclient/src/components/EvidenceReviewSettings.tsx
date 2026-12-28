// SPDX-License-Identifier: AGPL-3.0-only
/**
 * EvidenceReviewSettings: Settings → Evidence review.
 *
 * The organisation's assurance policy (#1486): two switches, both off until an
 * administrator turns them on. Any member can read them; the PATCH is
 * admin-only, so they render read-only below admin.
 *
 * Nothing is drawn as a switch until the policy has been read: "off" is a
 * statement about the organisation, not a placeholder.
 */
import { useEffect, useState } from 'react'
import { toast } from 'react-hot-toast'

import type { AssurancePolicy } from '../data/apiClient'
import { useAssurancePolicy, useUpdateAssurancePolicy } from '../hooks/useAssurancePolicy'
import { useOrgRoleState } from '../hooks/useHasOrgRole'

interface EvidenceReviewSettingsProps {
  organizationId: string
}

const RULES: Array<{ key: keyof AssurancePolicy; label: string; hint: string }> = [
  {
    key: 'require_reviewer_independence',
    label: 'Reviewer independence',
    hint:
      'Nobody can approve evidence, or decide on its AI assessment, when they are the only person who ' +
      'uploaded it. Files uploaded with an API key count as uploaded by the person who owns the key, so that ' +
      'person cannot approve them while this is on. If only one person in your organisation can review, ' +
      'evidence uploaded only by that person cannot be approved at all while this is on. Approvals already ' +
      'given stay as they are.',
  },
  {
    // Offered whether or not AI assessment is on for the platform: assessments
    // already stored keep counting, and this decides which of them do.
    key: 'require_evidence_attestation',
    label: 'Approval before AI assessments count',
    hint:
      'An AI assessment counts towards evidence quality scores only once a person has approved the evidence. ' +
      'Scores can go up or down when you switch this on, including on your trust portal: evidence nobody has ' +
      'approved, including evidence that was rejected, is left out of the quality score. This also applies to ' +
      'AI assessments already stored, even when AI assessment is switched off.',
  },
]

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

export default function EvidenceReviewSettings({ organizationId }: EvidenceReviewSettingsProps) {
  const { data: saved, isError, error } = useAssurancePolicy(organizationId)
  const update = useUpdateAssurancePolicy(organizationId)
  // The "only an administrator" line waits until the role is known to be missing.
  const { allowed: isAdmin, resolved: roleResolved } = useOrgRoleState(organizationId, 'admin')

  const [draft, setDraft] = useState<AssurancePolicy | undefined>(saved)
  useEffect(() => {
    setDraft(saved)
  }, [saved])

  // Only what differs is sent, so a change somebody else made to the other rule stands.
  const changes: Partial<AssurancePolicy> = {}
  if (saved && draft) {
    for (const { key } of RULES) {
      if (draft[key] !== saved[key]) changes[key] = draft[key]
    }
  }

  const handleSave = async () => {
    try {
      await update.mutateAsync(changes)
      toast.success('Evidence review settings saved')
    } catch (err) {
      toast.error(messageOf(err, 'Failed to save the evidence review settings'))
    }
  }

  return (
    <div className="settings-card evidence-review-settings" data-testid="evidence-review-settings">
      <h2>Evidence review</h2>
      <p className="settings-card-sub">
        What this organisation requires before it relies on a review of evidence.
      </p>

      {draft ? (
        <>
          <div className="trust-portal-toggle">
            {RULES.map(({ key, label, hint }) => (
              <div key={key} className="toggle-row">
                <label htmlFor={`evidence-review-${key}`} className="toggle-label">
                  <span className="toggle-label-text">{label}</span>
                  <span className="toggle-label-hint">{hint}</span>
                </label>
                <button
                  id={`evidence-review-${key}`}
                  type="button"
                  role="switch"
                  aria-checked={draft[key]}
                  aria-label={label}
                  className={`toggle-switch ${draft[key] ? 'toggle-switch-on' : 'toggle-switch-off'}`}
                  onClick={() => setDraft({ ...draft, [key]: !draft[key] })}
                  disabled={!isAdmin || update.isPending}
                >
                  <span className="toggle-switch-thumb" />
                </button>
              </div>
            ))}
          </div>

          {isAdmin ? (
            <div className="settings-actions">
              <button
                className="btn-primary"
                disabled={update.isPending || Object.keys(changes).length === 0}
                onClick={handleSave}
              >
                {update.isPending ? 'Saving...' : 'Save evidence review settings'}
              </button>
            </div>
          ) : roleResolved ? (
            <p className="settings-card-sub assessment-engine-muted">
              Only an organisation administrator can change the evidence review settings.
            </p>
          ) : null}
        </>
      ) : isError ? (
        <div role="alert" className="gov-error">
          {messageOf(error, 'Could not load the evidence review settings')}
        </div>
      ) : (
        <p className="settings-card-sub assessment-engine-muted">Loading…</p>
      )}
    </div>
  )
}
