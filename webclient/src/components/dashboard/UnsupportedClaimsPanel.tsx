// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getUnsupportedClaims } from '../../data/apiClient'
import { interactiveRowProps } from '../../data/interactiveRow'

interface UnsupportedClaimsPanelProps {
  orgId: string
  onNavigateToControl?: (scfId: string) => void
}

const ROWS_SHOWN = 5

/**
 * Controls the organisation claims with nothing behind them (#1497): counted
 * as implemented with no accepted evidence in date, or material and not
 * validated within the cadence. The Governance Oversight Report gives the same
 * count. Styled as its neighbour, "Evidence not yet tracked".
 */
export default function UnsupportedClaimsPanel({ orgId, onNavigateToControl }: UnsupportedClaimsPanelProps) {
  const [showAll, setShowAll] = useState(false)
  const { data, isLoading } = useQuery({
    queryKey: ['unsupported-claims', orgId],
    queryFn: () => getUnsupportedClaims(orgId),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  })
  const shown = showAll ? data?.items : data?.items.slice(0, ROWS_SHOWN)

  return (
    <div className="dashboard-card evidence-gaps-card">
      <div className="dashboard-card-header">
        <h3>Claims with nothing behind them</h3>
        {data && data.total > 0 && <span className="dashboard-card-count">{data.total}</span>}
      </div>
      {isLoading ? (
        <div className="gaps-loading">Loading claims...</div>
      ) : !data || !shown ? (
        <div className="gaps-error">Unable to load this list.</div>
      ) : data.total === 0 ? (
        <p className="dashboard-card-empty">
          Every implemented control has accepted evidence in date, and every material control is
          validated within its cadence.
        </p>
      ) : (
        <>
          <p className="dashboard-card-note">
            Implemented controls without accepted evidence in date, and material controls not
            validated within their cadence.
          </p>
          <div className={showAll ? 'gaps-list gaps-list--all' : 'gaps-list'}>
            {shown.map(claim => (
              <div
                key={claim.scf_id}
                className="gap-item"
                {...interactiveRowProps(onNavigateToControl && (() => onNavigateToControl(claim.scf_id)))}
              >
                <div className="gap-item-main">
                  <div className="gap-item-id">{claim.scf_id}</div>
                  {/* The reason's last words matter, so it wraps where a title would be cut. */}
                  <div className="gap-item-title" style={{ whiteSpace: 'normal' }}>
                    {claim.reasons.map(reason => (
                      <div key={reason}>{reason}</div>
                    ))}
                  </div>
                </div>
              </div>
            ))}
          </div>
          {data.total > ROWS_SHOWN && (
            <>
              {!showAll && (
                <p className="dashboard-card-note">
                  Showing {shown.length} of {data.total}
                </p>
              )}
              <button type="button" className="gaps-view-all" onClick={() => setShowAll(prev => !prev)}>
                {showAll ? `Show first ${ROWS_SHOWN}` : `View all ${data.total}`}
              </button>
            </>
          )}
        </>
      )}
    </div>
  )
}
