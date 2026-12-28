// SPDX-License-Identifier: AGPL-3.0-only
import type { ScopedControlStatsResponse } from '../../data/apiClient'
import type { CapabilityThemeResponse } from '../../types'

export interface HeadlineStats {
  /**
   * Mean of the scores of the themes with a control in scope; null while any
   * of those scores is withheld. The mean of the remaining themes would leave
   * out the ones nobody has assessed and read better than the organisation is
   * (#1481). A theme with nothing in scope has nothing to assess, so it neither
   * counts nor holds the figure back.
   */
  overallKps: number | null
  /** Themes with at least one control in scope. */
  inScopeThemes: number
  /** How many of those have an overall score. */
  assessedThemes: number
  /** Distinct at-risk controls in scope; null until the stats have loaded. */
  atRisk: number | null
}

/**
 * Figures for the KPI row above the theme cards.
 *
 * #1279: the at-risk headline must count each control once. A control maps to
 * several capability themes or to none, so summing the per-theme
 * `posture.at_risk` counts both double-counts and misses controls.
 * `scoped-controls/stats.at_risk` is the distinct figure the Dashboard reports.
 */
export function headlineStats(
  themes: CapabilityThemeResponse[],
  scopedStats: ScopedControlStatsResponse | undefined
): HeadlineStats | null {
  if (themes.length === 0) return null
  const inScope = themes.filter((t) => t.scoped_controls > 0)
  let compositeSum = 0
  let compositeCount = 0

  for (const t of inScope) {
    if (t.composite_score !== null) {
      compositeSum += t.composite_score
      compositeCount += 1
    }
  }

  return {
    overallKps:
      inScope.length > 0 && compositeCount === inScope.length ? compositeSum / compositeCount : null,
    inScopeThemes: inScope.length,
    assessedThemes: compositeCount,
    atRisk: scopedStats ? scopedStats.at_risk : null,
  }
}
