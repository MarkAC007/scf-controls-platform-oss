// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Board or list. The screen keeps the choice in its address (`?view=`), and the switch also
 * remembers it per screen in localStorage (`scf.view.<screen>`), so coming back to a screen by its
 * plain link opens the view last chosen there. An address that names a view wins over the memory.
 *
 * Only a choice made on the switch is remembered: opening a link that names a view does not
 * change what the person picked for themselves.
 */

export const WORK_VIEWS = ['board', 'list'] as const
export type WorkView = (typeof WORK_VIEWS)[number]

const storageKey = (screen: string) => `scf.view.${screen}`

const asView = (value: string | null | undefined): WorkView | null =>
  WORK_VIEWS.find(v => v === value) ?? null

/** The view last chosen on this screen, or null. Storage that is off or full reads as nothing remembered. */
export function rememberedView(screen: string): WorkView | null {
  try {
    return asView(window.localStorage.getItem(storageKey(screen)))
  } catch {
    return null
  }
}

export function rememberView(screen: string, view: WorkView): void {
  try {
    window.localStorage.setItem(storageKey(screen), view)
  } catch {
    // Not remembered is fine: the address still carries it.
  }
}

/** The view to open with: the one the address names, else the remembered one, else `fallback`. */
export function initialView(screen: string, fromAddress: string | null, fallback: WorkView): WorkView {
  return asView(fromAddress) ?? rememberedView(screen) ?? fallback
}

/** Columns for the board, rows for the list. */
const BOARD_ICON = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <rect x="1.5" y="2" width="3" height="10" rx="1" stroke="currentColor" strokeWidth="1.3" />
    <rect x="5.5" y="2" width="3" height="7" rx="1" stroke="currentColor" strokeWidth="1.3" />
    <rect x="9.5" y="2" width="3" height="8.5" rx="1" stroke="currentColor" strokeWidth="1.3" />
  </svg>
)
const LIST_ICON = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="M2 3.5h10M2 7h10M2 10.5h10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
)

export interface WorkViewSwitchProps {
  /** The screen's name for the memory: `tasks` is kept under `scf.view.tasks`. */
  screen: string
  value: WorkView
  onChange: (view: WorkView) => void
}

export default function WorkViewSwitch({ screen, value, onChange }: WorkViewSwitchProps) {
  return (
    <div className="tasks-view-switch" role="group" aria-label="View">
      {WORK_VIEWS.map(view => (
        <button
          key={view}
          type="button"
          className={`tasks-view-switch-btn${value === view ? ' tasks-view-switch-btn--active' : ''}`}
          aria-pressed={value === view}
          onClick={() => {
            rememberView(screen, view)
            onChange(view)
          }}
        >
          {view === 'board' ? BOARD_ICON : LIST_ICON}
          {view === 'board' ? 'Board' : 'List'}
        </button>
      ))}
    </div>
  )
}
