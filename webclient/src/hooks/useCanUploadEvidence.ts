// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react'

import { listEvidenceFiles } from '../data/apiClient'
import { useOrgRoleState, type OrgRoleState } from './useHasOrgRole'

/**
 * May this person add a file to this evidence item (#1498)?
 *
 * An editor may, on every item. A viewer may on an item that is theirs, and
 * the server says which those are (`can_upload` on the item's file list): the
 * rule is not restated here. A viewer costs one request, an editor none.
 *
 * Same contract as `useOrgRoleState`: a courtesy, not a boundary, and it fails
 * closed. `resolved` stays false until the answer is known.
 */
export function useCanUploadEvidence(
  orgId: string | null | undefined,
  evidenceId: string | null | undefined,
): OrgRoleState {
  const editor = useOrgRoleState(orgId, 'editor')
  const item = editor.resolved && !editor.allowed && orgId && evidenceId
    ? `${orgId}/${evidenceId}`
    : null
  const [answer, setAnswer] = useState<{ item: string; allowed: boolean } | null>(null)

  useEffect(() => {
    if (!item || !orgId || !evidenceId) return
    let current = true
    // Wrapped so a synchronous throw is a failed answer like any other.
    Promise.resolve()
      .then(() => listEvidenceFiles(evidenceId, orgId))
      .then(list => list.can_upload === true)
      .catch(() => false)
      .then(allowed => { if (current) setAnswer({ item, allowed }) })
    return () => { current = false }
  }, [item, orgId, evidenceId])

  if (!item) return editor
  return answer?.item === item
    ? { allowed: answer.allowed, resolved: true }
    : { allowed: false, resolved: false }
}
