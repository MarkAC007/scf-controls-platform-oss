// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Document generation settings — the on/off switch and the self-approval
 * switch.
 *
 * Every generator fills its document from the organisation's own records; none
 * calls a language model. Generation is on by default; an administrator can
 * switch it off. The API enforces the switches; this card only shows them.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'react-hot-toast'
import { useHasOrgRole } from '../../hooks/useHasOrgRole'
import { getDocGenSettings, updateDocGenSettings } from '../../data/documentsApi'

interface Props {
  organizationId: string
  /**
   * Admin-only actions are hidden for non-admins; the API refuses them too.
   * Left out, the card works it out from the viewer's role in the organisation.
   */
  canAdminister?: boolean
}

export const DOC_GEN_ADMIN_DOC_URL =
  'https://docs.scfcontrolsplatform.app/admin-guide/document-generation/'

export default function DocGenSettingsCard({ organizationId, canAdminister: canAdministerProp }: Props) {
  const isAdmin = useHasOrgRole(organizationId, 'admin')
  const canAdminister = canAdministerProp ?? isAdmin
  const queryClient = useQueryClient()

  const { data: settings, isLoading } = useQuery({
    queryKey: ['docgen-settings', organizationId],
    queryFn: () => getDocGenSettings(organizationId),
  })

  const mutation = useMutation({
    mutationFn: (payload: Parameters<typeof updateDocGenSettings>[1]) =>
      updateDocGenSettings(organizationId, payload),
    onSuccess: (next) => {
      queryClient.setQueryData(['docgen-settings', organizationId], next)
      queryClient.invalidateQueries({ queryKey: ['documents', organizationId] })
      toast.success('Document generation settings updated')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (isLoading || !settings) {
    return (
      <div className="settings-card">
        <h2>Document Generation</h2>
        <p className="settings-card-sub">Loading…</p>
      </div>
    )
  }

  const busy = mutation.isPending

  return (
    <div className="settings-card doc-settings-card">
      <div className="doc-settings-head">
        <div>
          <h2>Document Generation</h2>
          <p className="settings-card-sub">
            Documents filled from your organisation&apos;s own records: Statement
            of Applicability, control status, evidence schedule and the ISMS core
            documents.
          </p>
        </div>
        <span className={`doc-status-pill ${settings.enabled ? 'is-on' : 'is-off'}`}>
          {settings.enabled ? 'Enabled' : 'Disabled'}
        </span>
      </div>

      {settings.platform_disabled && (
        <div className="doc-notice doc-notice-warning">
          <strong>Disabled platform-wide.</strong> An operator has switched
          document generation off for this deployment. Your organisation
          settings are preserved but no generation will run.
        </div>
      )}

      {/* ── Toggles ─────────────────────────────────────────────────────── */}
      <div className="doc-toggle-row">
        <div className="doc-toggle-copy">
          <strong>Enable document generation</strong>
          <span>
            On by default. Switching it off stops new documents being
            generated; documents already produced are kept.
          </span>
        </div>
        <button
          type="button"
          className={`toggle-switch ${settings.enabled ? 'is-on' : ''}`}
          disabled={busy || !canAdminister}
          onClick={() => mutation.mutate({ enabled: !settings.enabled })}
          aria-pressed={settings.enabled}
          aria-label="Enable document generation"
        >
          <span className="toggle-knob" />
        </button>
      </div>

      {/* #1405. Absent from an older backend, so the row is too. */}
      {settings.allow_self_approval !== undefined && (
        <div className="doc-toggle-row">
          <div className="doc-toggle-copy">
            <strong>Allow self-approval</strong>
            <span>
              For organisations with one admin. The author may approve and
              publish their own document. Off by default; turning it on or off
              is written to the audit log.
            </span>
          </div>
          <button
            type="button"
            className={`toggle-switch ${settings.allow_self_approval ? 'is-on' : ''}`}
            disabled={busy || !canAdminister}
            onClick={() =>
              mutation.mutate({ allow_self_approval: !settings.allow_self_approval })
            }
            aria-pressed={settings.allow_self_approval}
            aria-label="Allow self-approval"
          >
            <span className="toggle-knob" />
          </button>
        </div>
      )}

    </div>
  )
}
