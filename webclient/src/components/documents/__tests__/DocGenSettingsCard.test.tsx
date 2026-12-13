// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Who may switch document generation on and off.
 */
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi, beforeEach } from 'vitest'

import DocGenSettingsCard from '../DocGenSettingsCard'
import { ConfirmProvider } from '../../../contexts/ConfirmContext'
import {
  getDocGenSettings,
  updateDocGenSettings,
  type DocGenSettings,
} from '../../../data/documentsApi'

// The viewer's role in the organisation, switchable per test. The suites above
// the role-gating block run as 'admin'; that block (#1273) sets its own.
const role = vi.hoisted(() => ({ rank: 'admin' as 'viewer' | 'editor' | 'admin' | 'unknown' }))
vi.mock('../../../hooks/useHasOrgRole', () => {
  const order: Record<string, number> = { viewer: 0, editor: 1, admin: 2 }
  // 'unknown' is the window before the membership lookup returns: nothing is allowed yet.
  const has = (_org: unknown, min: 'viewer' | 'editor' | 'admin') => order[role.rank] >= order[min]
  return { useHasOrgRole: has, useIsOrgEditor: (org: unknown) => has(org, 'editor') }
})

vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../data/documentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../data/documentsApi')>()
  return {
    ...actual, getDocGenSettings: vi.fn(), updateDocGenSettings: vi.fn(),
  }
})

const SETTINGS = {
  enabled: true, derivative_generators_enabled: false, licence_acknowledged: true,
  licence_acknowledged_at: null, licence_acknowledged_by_email: null, licence_text_version: null,
  daily_generation_limit: 10, platform_disabled: false, acknowledgement_text: '',
} as unknown as DocGenSettings

function renderCard() {
  vi.mocked(getDocGenSettings).mockResolvedValue(SETTINGS)
  vi.mocked(updateDocGenSettings).mockResolvedValue(SETTINGS)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ConfirmProvider>
        <DocGenSettingsCard organizationId="org-1" />
      </ConfirmProvider>
    </QueryClientProvider>,
  )
}

// ── Role gating (#1273) ─────────────────────────────────────────────────────
import { afterEach as afterEachRoleTest } from 'vitest'

describe('DocGenSettingsCard — who may switch document generation', () => {
  afterEachRoleTest(() => { role.rank = 'admin' })
  beforeEach(() => vi.clearAllMocks())

  // 'unknown': the card has no notice to withhold, so the window before the
  // role is known only has to keep the toggle off.
  it.each(['unknown', 'viewer', 'editor'] as const)('holds the toggle disabled for a %s', async (rank) => {
    role.rank = rank
    renderCard()
    expect(await screen.findByRole('button', { name: 'Enable document generation' })).toBeDisabled()
  })

  it('leaves them live for an admin', async () => {
    role.rank = 'admin'
    renderCard()
    expect(await screen.findByRole('button', { name: 'Enable document generation' })).toBeEnabled()
  })
})
