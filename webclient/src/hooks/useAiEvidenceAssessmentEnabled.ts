// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Whether the backend has AI evidence assessment switched on.
 *
 * The switch is `AI_EVIDENCE_ASSESSMENT_ENABLED` on the backend and worker,
 * off by default, reported by `GET /api/features`. While it is off the assess
 * buttons are replaced with a plain "switched off" note rather than left to
 * fail with an error.
 *
 * Returns `null` until the answer is known, and also when the features call
 * fails or comes from a backend too old to report the switch: callers treat
 * `null` as "show what was shown before", and the API itself still refuses
 * an assessment while the switch is off.
 *
 * One request per page load, shared by every component that asks.
 */
import { useEffect, useState } from 'react'

import type { ServerFeatureFlags } from '../data/featureFlags'

export const AI_ASSESSMENT_SWITCHED_OFF_NOTE =
  'AI evidence assessment is switched off on this platform.'

let cached: Promise<boolean | null> | null = null

function fetchSwitch(): Promise<boolean | null> {
  if (!cached) {
    cached = fetch('/api/features')
      .then(r => (r.ok ? (r.json() as Promise<ServerFeatureFlags>) : null))
      .then(flags =>
        flags && typeof flags.ai_evidence_assessment === 'boolean'
          ? flags.ai_evidence_assessment
          : null,
      )
      .catch(() => null)
  }
  return cached
}

export function useAiEvidenceAssessmentEnabled(): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  useEffect(() => {
    let live = true
    void fetchSwitch().then(value => {
      if (live) setEnabled(value)
    })
    return () => {
      live = false
    }
  }, [])
  return enabled
}
