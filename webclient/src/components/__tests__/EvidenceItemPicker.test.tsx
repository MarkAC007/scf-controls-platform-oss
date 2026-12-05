// SPDX-License-Identifier: AGPL-3.0-only
/**
 * EvidenceItemPicker — choosing the evidence item a new task is for, when the
 * form was opened from Task Management rather than from an evidence item.
 *
 * The task needs the tracking row's `id` (a UUID), not the evidence id the
 * person reads (`E-GOV-01`). Every assertion on a pick therefore checks the
 * tracking id that comes out, because a picker that hands back the evidence id
 * looks right on screen and 404s on save.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import EvidenceItemPicker, { type PickedEvidence } from '../tasks/EvidenceItemPicker'
import { getEvidenceTracking } from '../../data/apiClient'
import { fetchBulkEvidence } from '../../data/catalogApi'
import { useModalDismiss } from '../../hooks/useModalDismiss'

vi.mock('../../data/apiClient', () => ({
  getEvidenceTracking: vi.fn(),
}))

vi.mock('../../data/catalogApi', () => ({
  fetchBulkEvidence: vi.fn(),
}))

const mockTracking = vi.mocked(getEvidenceTracking)
const mockCatalog = vi.mocked(fetchBulkEvidence)

const ORG = 'org-picker'

function row(id: string | undefined, evidenceId: string) {
  return {
    ...(id === undefined ? {} : { id }),
    organization_id: ORG,
    evidence_id: evidenceId,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  } as Awaited<ReturnType<typeof getEvidenceTracking>>[number]
}

const ROWS = [
  row('trk-iac-07', 'E-IAC-07'),
  row('trk-gov-02', 'E-GOV-02'),
  row('trk-gov-01', 'E-GOV-01'),
  // A row the API sent without a tracking id cannot be the parent of a task.
  row(undefined, 'E-NOID-01'),
  row('', 'E-BLANK-01'),
]

const CATALOG = {
  'E-GOV-01': { evidence_id: 'E-GOV-01', artifact_title: 'Cybersecurity program charter' },
  // Legacy catalogue entries only carry `evidence_title`.
  'E-GOV-02': { evidence_id: 'E-GOV-02', evidence_title: 'Board meeting minutes' },
  'E-IAC-07': { evidence_id: 'E-IAC-07', artifact_title: 'MFA configuration screenshots' },
  'E-NOID-01': { evidence_id: 'E-NOID-01', artifact_title: 'Orphan row' },
}

let alertSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
  mockTracking.mockResolvedValue(ROWS)
  mockCatalog.mockResolvedValue(CATALOG)
})

afterEach(() => {
  expect(alertSpy).not.toHaveBeenCalled()
  alertSpy.mockRestore()
})

/** The picker as a parent uses it: controlled, inside a modal that closes on Escape. */
function Harness({
  onChange,
  onModalClose = vi.fn(),
  invalid,
  describedBy,
}: {
  onChange: (next: PickedEvidence | null) => void
  onModalClose?: () => void
  invalid?: boolean
  describedBy?: string
}) {
  useModalDismiss(true, onModalClose)
  const [value, setValue] = useState<PickedEvidence | null>(null)
  return (
    <div role="dialog" aria-modal="true">
      <EvidenceItemPicker
        organizationId={ORG}
        value={value}
        onChange={next => {
          onChange(next)
          setValue(next)
        }}
        idPrefix="t"
        invalid={invalid}
        describedBy={describedBy}
      />
      {describedBy && <p id={describedBy}>Choose the evidence item this task is for.</p>}
    </div>
  )
}

async function renderReady(props: Partial<Parameters<typeof Harness>[0]> = {}) {
  const onChange = vi.fn()
  const onModalClose = vi.fn()
  render(<Harness onChange={onChange} onModalClose={onModalClose} {...props} />)
  const search = await screen.findByRole('combobox', { name: 'Evidence item' })
  await waitFor(() => expect(search).not.toBeDisabled())
  return { onChange, onModalClose, search }
}

const optionTexts = () =>
  screen.getAllByRole('option').map(o => within(o).getAllByText(/./).map(n => n.textContent).join(' '))

describe('EvidenceItemPicker', () => {
  it('says it is loading, then offers only rows that carry a tracking id', async () => {
    const user = userEvent.setup()
    render(<Harness onChange={vi.fn()} />)

    expect(screen.getByText('Loading evidence items…')).toBeInTheDocument()

    const search = await screen.findByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(search).not.toBeDisabled())
    expect(screen.queryByText('Loading evidence items…')).not.toBeInTheDocument()
    expect(mockTracking).toHaveBeenCalledWith(ORG)
    expect(search).toHaveAttribute('type', 'search')
    // The e2e suite needs `input.task-modal-input[type="text"]` to be the title alone.
    expect(search).not.toHaveClass('task-modal-input')

    await user.click(search)
    expect(search).toHaveAttribute('aria-expanded', 'true')
    const listbox = screen.getByRole('listbox')
    expect(search).toHaveAttribute('aria-controls', listbox.id)

    // Sorted by evidence id; titles from artifact_title, or evidence_title for legacy entries.
    expect(optionTexts()).toEqual([
      'E-GOV-01 Cybersecurity program charter',
      'E-GOV-02 Board meeting minutes',
      'E-IAC-07 MFA configuration screenshots',
    ])
    expect(screen.queryByText('E-NOID-01')).not.toBeInTheDocument()
    expect(screen.queryByText('E-BLANK-01')).not.toBeInTheDocument()
  })

  it('filters by evidence id and by every word of the title', async () => {
    const user = userEvent.setup()
    const { search } = await renderReady()

    await user.type(search, 'iac')
    expect(optionTexts()).toEqual(['E-IAC-07 MFA configuration screenshots'])

    await user.clear(search)
    await user.type(search, 'screenshots MFA')
    expect(optionTexts()).toEqual(['E-IAC-07 MFA configuration screenshots'])

    // One word from the id, one from the title: both must match the same item.
    await user.clear(search)
    await user.type(search, 'gov minutes')
    expect(optionTexts()).toEqual(['E-GOV-02 Board meeting minutes'])

    await user.clear(search)
    await user.type(search, 'gov')
    expect(optionTexts()).toEqual([
      'E-GOV-01 Cybersecurity program charter',
      'E-GOV-02 Board meeting minutes',
    ])

    await user.clear(search)
    await user.type(search, 'payroll')
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByText('No evidence items match “payroll”.')).toBeInTheDocument()
  })

  it('moves with the arrow, Home and End keys and picks with Enter', async () => {
    const user = userEvent.setup()
    const { search, onChange } = await renderReady()

    await user.click(search)
    await user.keyboard('{ArrowDown}')
    const active = () => document.getElementById(search.getAttribute('aria-activedescendant') ?? '')
    expect(active()).toHaveTextContent('E-GOV-01')
    expect(active()).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{ArrowDown}{ArrowDown}')
    expect(active()).toHaveTextContent('E-IAC-07')
    await user.keyboard('{ArrowDown}')
    expect(active()).toHaveTextContent('E-IAC-07')
    await user.keyboard('{Home}')
    expect(active()).toHaveTextContent('E-GOV-01')
    await user.keyboard('{End}')
    expect(active()).toHaveTextContent('E-IAC-07')
    await user.keyboard('{ArrowUp}')
    expect(active()).toHaveTextContent('E-GOV-02')

    await user.keyboard('{Enter}')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith({
      trackingId: 'trk-gov-02',
      evidenceId: 'E-GOV-02',
      title: 'Board meeting minutes',
    })

    // The choice is shown as a compact row, and focus lands on its Change button.
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    const picked = screen.getByRole('group', { name: 'Evidence item' })
    expect(picked).toHaveTextContent('E-GOV-02')
    expect(picked).toHaveTextContent('Board meeting minutes')
    expect(screen.getByRole('button', { name: /change/i })).toHaveFocus()
  })

  it('does nothing on Enter when no option is active', async () => {
    const user = userEvent.setup()
    const { search, onChange } = await renderReady()

    await user.type(search, 'gov{Enter}')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('picks with the mouse', async () => {
    const user = userEvent.setup()
    const { search, onChange } = await renderReady()

    await user.click(search)
    await user.click(screen.getByRole('option', { name: /E-IAC-07/ }))
    expect(onChange).toHaveBeenCalledWith({
      trackingId: 'trk-iac-07',
      evidenceId: 'E-IAC-07',
      title: 'MFA configuration screenshots',
    })
  })

  it('Change clears the pick and reopens the search', async () => {
    const user = userEvent.setup()
    const { search, onChange } = await renderReady()

    await user.click(search)
    await user.click(screen.getByRole('option', { name: /E-GOV-01/ }))
    await user.click(screen.getByRole('button', { name: /change/i }))

    expect(onChange).toHaveBeenLastCalledWith(null)
    const reopened = screen.getByRole('combobox', { name: 'Evidence item' })
    expect(reopened).toHaveFocus()
    expect(reopened).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('Escape closes an open list and leaves the modal open; the next Escape is the modal’s', async () => {
    const user = userEvent.setup()
    const { search, onModalClose } = await renderReady()

    await user.click(search)
    expect(search).toHaveAttribute('aria-expanded', 'true')

    await user.keyboard('{Escape}')
    expect(search).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(onModalClose).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    expect(onModalClose).toHaveBeenCalledTimes(1)
  })

  it('shows a load failure as an alert, and Try again reloads', async () => {
    const user = userEvent.setup()
    mockTracking.mockRejectedValueOnce(new Error('Organisation not found'))
    render(<Harness onChange={vi.fn()} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The evidence items could not be loaded.')
    expect(alert).toHaveTextContent('Organisation not found')
    expect(screen.getByRole('combobox', { name: 'Evidence item' })).toBeDisabled()

    await user.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(mockTracking).toHaveBeenCalledTimes(2)

    const search = screen.getByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(search).not.toBeDisabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(search)
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('hides a generic API status line behind the plain sentence', async () => {
    mockTracking.mockRejectedValueOnce(new Error('API Error: 500 Internal Server Error'))
    render(<Harness onChange={vi.fn()} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The evidence items could not be loaded.')
    expect(alert).not.toHaveTextContent('API Error')
  })

  it('still lists the items by id when the titles cannot be fetched', async () => {
    const user = userEvent.setup()
    mockCatalog.mockRejectedValueOnce(new Error('catalog down'))
    const { search, onChange } = await renderReady()

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(search)
    expect(optionTexts()).toEqual(['E-GOV-01', 'E-GOV-02', 'E-IAC-07'])

    await user.type(search, 'iac{ArrowDown}{Enter}')
    expect(onChange).toHaveBeenCalledWith({ trackingId: 'trk-iac-07', evidenceId: 'E-IAC-07', title: '' })
  })

  it('says so when nothing is tracked yet', async () => {
    mockTracking.mockResolvedValueOnce([])
    render(<Harness onChange={vi.fn()} />)

    expect(
      await screen.findByText('No evidence items are being tracked yet. Track an item in Evidence first.')
    ).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Evidence item' })).toBeDisabled()
  })

  it('treats rows without a tracking id as nothing tracked', async () => {
    mockTracking.mockResolvedValueOnce([row(undefined, 'E-NOID-01'), row('', 'E-BLANK-01')])
    render(<Harness onChange={vi.fn()} />)

    expect(
      await screen.findByText('No evidence items are being tracked yet. Track an item in Evidence first.')
    ).toBeInTheDocument()
  })

  it('shows at most 50 options and says how many more a narrower search would reach', async () => {
    const user = userEvent.setup()
    const many = Array.from({ length: 62 }, (_, i) => row(`trk-${i}`, `E-AST-${String(i + 1).padStart(2, '0')}`))
    mockTracking.mockResolvedValueOnce(many)
    mockCatalog.mockResolvedValueOnce({})
    const { search } = await renderReady()

    await user.click(search)
    expect(screen.getAllByRole('option')).toHaveLength(50)
    expect(screen.getByText('Keep typing to narrow 12 more')).toBeInTheDocument()

    await user.type(search, 'E-AST-6')
    expect(optionTexts()).toEqual(['E-AST-60', 'E-AST-61', 'E-AST-62'])
    expect(screen.queryByText(/Keep typing/)).not.toBeInTheDocument()
  })

  it('carries the parent’s invalid state and message onto the field', async () => {
    const { search } = await renderReady({ invalid: true, describedBy: 'picker-error' })

    expect(search).toHaveAttribute('aria-invalid', 'true')
    expect(search.getAttribute('aria-describedby')?.split(' ')).toContain('picker-error')
    expect(search).toHaveAccessibleDescription(/Choose the evidence item this task is for\./)
  })

  it('ignores a load that finishes after the organisation changed', async () => {
    let resolveFirst: (rows: typeof ROWS) => void = () => {}
    mockTracking.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
    mockTracking.mockResolvedValueOnce([row('trk-other', 'E-OTHER-01')])
    mockCatalog.mockResolvedValue({})

    const { rerender } = render(
      <EvidenceItemPicker organizationId="org-a" value={null} onChange={vi.fn()} idPrefix="t" />
    )
    rerender(<EvidenceItemPicker organizationId="org-b" value={null} onChange={vi.fn()} idPrefix="t" />)
    const search = await screen.findByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(search).not.toBeDisabled())

    await act(async () => resolveFirst(ROWS))
    fireEvent.click(search)
    expect(optionTexts()).toEqual(['E-OTHER-01'])
  })
})
