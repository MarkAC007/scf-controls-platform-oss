// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useState } from 'react'

/*
 * Link suggestions a person has set aside, remembered in this browser only.
 *
 * Suggestions are worked out on every read and are never stored, so there is
 * nothing on the server to mark. Dismissing hides the listed ids here; a new
 * match (after a regeneration, say) is a different id and shows again.
 * Clearing the browser's storage brings dismissed ones back, which is safe:
 * a suggestion only ever offers a link, it never makes one.
 */

const PREFIX = 'scf.linkSuggestions.dismissed'

function read(key: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [])
  } catch {
    return new Set()
  }
}

function write(key: string, ids: Set<string>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify([...ids]))
  } catch {
    // Storage full or blocked: the dismissal lasts until the page reloads.
  }
}

/**
 * @param scope `evidence:<evidence id>` (dismissed document ids) or
 *   `document:<document id>` (dismissed evidence ids).
 */
export function useDismissedLinkSuggestions(orgId: string, scope: string) {
  const key = `${PREFIX}.${orgId}.${scope}`
  const [state, setState] = useState<{ key: string; ids: Set<string> }>(() => ({ key, ids: read(key) }))
  const dismissed = state.key === key ? state.ids : read(key)

  const dismiss = useCallback(
    (ids: string[]) => {
      const next = new Set(state.key === key ? state.ids : read(key))
      ids.forEach(id => next.add(id))
      write(key, next)
      setState({ key, ids: next })
    },
    [key, state],
  )

  return { dismissed, dismiss }
}
