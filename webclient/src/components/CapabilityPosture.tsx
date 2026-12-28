// SPDX-License-Identifier: AGPL-3.0-only
import { useState, useMemo } from 'react'
import { useCapabilityThemes, useCapabilityThemeEvidencePosture } from '../hooks/useCapabilityThemes'
import { useScopedControlsStats } from '../hooks/useScopedControlsQuery'
import ThemeCard from './capability-posture/ThemeCard'
import ThemeDetail from './capability-posture/ThemeDetail'
import { formatAxisPercent } from './capability-posture/axisHelpers'
import { headlineStats } from './capability-posture/headlineStats'
import type { CapabilityThemeResponse, CapabilityThemeEvidencePosture } from '../types'

interface CapabilityPostureProps {
  organizationId: string
}

export default function CapabilityPosture({ organizationId }: CapabilityPostureProps) {
  const { data, isLoading, error } = useCapabilityThemes(organizationId)
  const { data: evidenceData } = useCapabilityThemeEvidencePosture(organizationId)
  // #808: the scoped headline must be the DISTINCT in-scope control count. A
  // control legitimately maps to several capability themes, so summing the
  // per-theme scoped counts counts it once per theme and overstates scope.
  // `scoped-controls/stats.in_scope` is the same authoritative figure the GRC
  // Dashboard reports; the per-theme `X of Y scoped` cards stay as they are.
  const { data: scopedStats } = useScopedControlsStats(organizationId)
  const [selectedTheme, setSelectedTheme] = useState<string | null>(null)

  const themes = data?.themes ?? []

  // Index evidence posture by theme_code for O(1) lookup
  const evidenceByTheme = useMemo(() => {
    const map: Record<string, CapabilityThemeEvidencePosture> = {}
    for (const ep of evidenceData?.themes ?? []) {
      map[ep.theme_code] = ep
    }
    return map
  }, [evidenceData])

  // #1279: the at-risk headline is the DISTINCT count from the same stats, for
  // the same reason. The per-theme `N at risk` badges stay as they are.
  const aggregateStats = useMemo(() => headlineStats(themes, scopedStats), [themes, scopedStats])

  const selectedThemeData: CapabilityThemeResponse | undefined = useMemo(
    () => themes.find((t) => t.theme_code === selectedTheme),
    [themes, selectedTheme]
  )

  if (selectedThemeData) {
    return (
      <ThemeDetail
        theme={selectedThemeData}
        evidencePosture={evidenceByTheme[selectedThemeData.theme_code]}
        organizationId={organizationId}
        onBack={() => setSelectedTheme(null)}
      />
    )
  }

  return (
    <div className="cp-container">
      {/* Same header idiom as the Dashboard: the utility bar carries the page
          title, the page opens with a subtitle and a full-width KPI row. */}
      <div className="dashboard-header">
        <p className="page-subtitle">Monitor capability themes across control domains and organizational maturity.</p>
      </div>
      {aggregateStats && (
        <div className="kpi-row">
          <div className="kpi-card">
            <div className="kpi-card-header">
              <span className="kpi-label">OVERALL KPS</span>
            </div>
            <div className="kpi-value">{formatAxisPercent(aggregateStats.overallKps)}</div>
            {aggregateStats.overallKps === null && aggregateStats.inScopeThemes > 0 && (
              <p className="ismsm-kpi-sub">
                {aggregateStats.assessedThemes} of {aggregateStats.inScopeThemes} themes fully assessed
              </p>
            )}
            <div className="kpi-glow"></div>
          </div>
          <div className="kpi-card">
            <div className="kpi-card-header">
              <span className="kpi-label">SCOPED CONTROLS</span>
            </div>
            <div className="kpi-value" data-testid="cp-scoped-controls">
              {scopedStats ? scopedStats.in_scope : '—'}
            </div>
            <div className="kpi-glow"></div>
          </div>
          {aggregateStats.atRisk !== null && aggregateStats.atRisk > 0 && (
            <div className="kpi-card">
              <div className="kpi-card-header">
                <span className="kpi-label">AT RISK</span>
              </div>
              <div className="kpi-value" style={{ color: 'var(--destructive)' }}>{aggregateStats.atRisk}</div>
              <div className="kpi-glow"></div>
            </div>
          )}
        </div>
      )}

      {isLoading ? (
        <div className="cp-grid">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="cp-theme-card cp-skeleton">
              <div className="cp-skeleton-line cp-skeleton-title" />
              <div className="cp-skeleton-line cp-skeleton-bar" />
              <div className="cp-skeleton-line cp-skeleton-footer" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="cp-error">
          <p>Failed to load capability themes: {(error as Error).message}</p>
        </div>
      ) : themes.length === 0 ? (
        <div className="cp-empty">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="cp-empty-icon">
            <polygon points="12 2 2 7 12 12 22 7 12 2" />
            <polyline points="2 17 12 22 22 17" />
            <polyline points="2 12 12 17 22 12" />
          </svg>
          <h3>No capability posture data yet</h3>
          <p>Start by adding controls in the Control Library to see capability theme posture.</p>
        </div>
      ) : (
        <div className="cp-grid">
          {themes.map((theme) => (
            <ThemeCard
              key={theme.theme_code}
              theme={theme}
              evidencePosture={evidenceByTheme[theme.theme_code]}
              onClick={setSelectedTheme}
            />
          ))}
        </div>
      )}
    </div>
  )
}
