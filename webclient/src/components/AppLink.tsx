// SPDX-License-Identifier: AGPL-3.0-only
/**
 * AppLink — a real link to another object in the app.
 *
 * Every cross-reference (control → evidence, risk → control, audit row →
 * object) renders through this so it behaves like a link everywhere: a tab
 * stop, Enter to follow, a URL to copy, and Cmd/Ctrl/middle-click to open in
 * a new tab. A plain click navigates in place through `navigateToSearch`,
 * which leaves a history entry so Back returns to the source.
 *
 * Callers name a destination, never a query string: this is the one
 * component that turns an object into a URL, so the screens that link out
 * stay off the closed list of address-bar writers
 * (EvidenceReview.deeplink.test.ts).
 */
import type { MouseEvent, ReactNode } from 'react'
import {
  controlItemSearch,
  documentReaderSearch,
  evidenceItemSearch,
  navigateToSearch,
  toSearchString,
  withAnalyticsView,
  withCapabilityTestItem,
  withDeficiencyItem,
  withEvidenceView,
  withIsmsFilters,
  withIsmsMetric,
  withIsmsObjective,
  withIsmsSection,
  withLibraryMode,
  withRiskItem,
  withSystemItem,
  withTab,
  withTaskItem,
  withVendorItem,
  type LibraryMode,
} from '../data/appUrl'

export type AppDestination =
  /** `mode` defaults to in-scope; pass full-library for a control outside scope. */
  | { kind: 'control'; id: string; mode?: LibraryMode }
  | { kind: 'evidence' | 'risk' | 'vendor' | 'system' | 'task' | 'capability-test' | 'deficiency'; id: string }
  /** One generated document, open in the reader. */
  | { kind: 'document'; id: string }
  /** The library list, with no control selected. */
  | { kind: 'library'; mode?: LibraryMode }
  /** One security objective, focused in the ISMS profile's register. */
  | { kind: 'objective'; id: string }
  /** The objectives register with nothing focused. */
  | { kind: 'objectives-register' }
  /** The ISMS metrics dashboard on the Analytics tab; `status` opens it on that status pill alone. */
  | { kind: 'isms-metrics'; status?: string }
  /** One objective's metric detail screen on the Analytics tab. */
  | { kind: 'isms-metric'; id: string }
  /** A register's list, with nothing selected. The audit programme has no per-record link. */
  | { kind: 'register'; of: RegisterName }

export type RegisterName = 'risk' | 'vendor' | 'evidence' | 'library' | 'capability-test' | 'deficiencies' | 'audit-programme'

/** The destination's query string, built on top of the current one. */
export function destinationSearch(search: string, to: AppDestination): string {
  switch (to.kind) {
    case 'control':
      return controlItemSearch(search, to.id, to.mode)
    case 'evidence':
      return evidenceItemSearch(search, to.id)
    case 'document':
      return documentReaderSearch(search, to.id)
    case 'risk':
      return withRiskItem(search, to.id)
    case 'vendor':
      return withVendorItem(search, to.id)
    case 'system':
      return withSystemItem(search, to.id)
    case 'task':
      return withTaskItem(search, to.id)
    case 'capability-test':
      return withCapabilityTestItem(search, to.id)
    case 'deficiency':
      return withDeficiencyItem(search, to.id)
    case 'library':
      return withLibraryMode(search, to.mode ?? 'in-scope')
    case 'objective':
      return withIsmsObjective(search, to.id)
    case 'objectives-register':
      return withIsmsObjective(search, null)
    case 'isms-metrics': {
      const list = withAnalyticsView(search, 'isms-metrics')
      return to.status ? withIsmsFilters(list, { team: '', clause: '', status: to.status }) : list
    }
    case 'isms-metric':
      return withIsmsMetric(search, to.id)
    case 'register':
      return registerSearch(search, to.of)
  }
}

function registerSearch(search: string, of: RegisterName): string {
  switch (of) {
    case 'risk':
      return withRiskItem(search, null)
    case 'vendor':
      return withVendorItem(search, null)
    case 'evidence':
      return withEvidenceView(withTab(search, 'evidence'), 'workspace')
    case 'library':
      return withLibraryMode(search, 'in-scope')
    case 'capability-test':
      return withCapabilityTestItem(search, null)
    case 'deficiencies':
      return withTab(search, 'deficiencies')
    case 'audit-programme':
      return withIsmsSection(search, 'audit_programme')
  }
}

/**
 * Go to a destination in place, as a plain click on its link would. For rows
 * that cannot be anchors, such as a notification in the bell, so they still
 * name an object rather than write the address bar themselves.
 */
export function navigateToDestination(to: AppDestination): void {
  const detail = to.kind === 'task' || to.kind === 'deficiency' || to.kind === 'capability-test'
  navigateToSearch(destinationSearch(currentSearch(), to), { detail })
}

interface AppLinkProps {
  to: AppDestination
  children: ReactNode
  className?: string
  title?: string
  'aria-label'?: string
  'data-testid'?: string
  /**
   * Navigate through an existing App handler instead of the URL alone. The
   * href is still rendered, so keyboard and new-tab behaviour are unchanged.
   */
  onNavigate?: () => void
}

function currentSearch(): string {
  return window.location.search.replace(/^\?/, '')
}

export default function AppLink({ to, children, onNavigate, ...rest }: AppLinkProps) {
  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    // Leave anything but a plain primary click to the browser: new tab,
    // new window, download, context menu.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return
    }
    e.preventDefault()
    // Links sit inside clickable rows and cards; the row must not also act.
    e.stopPropagation()
    // Built at click time, so parameters written since render are kept.
    if (onNavigate) onNavigate()
    else navigateToDestination(to)
  }

  return (
    <a
      href={`${window.location.pathname}${toSearchString(destinationSearch(currentSearch(), to))}`}
      onClick={handleClick}
      {...rest}
    >
      {children}
    </a>
  )
}
