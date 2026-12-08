// SPDX-License-Identifier: AGPL-3.0-only
/**
 * DocumentReader breadcrumb + pager bar tests.
 *
 * Task 7 (Phase 4): adds a breadcrumb "‹ Generated Documents / <name>" and a
 * "k of N documents" pager above the existing masthead.
 *
 * TDD: these tests are written first and drive the implementation.
 *
 * Coverage:
 *   - Breadcrumb renders "Generated Documents" back link and doc name
 *   - Pager shows "k of N documents" position text
 *   - Prev/next buttons fire onPrev/onNext
 *   - Pager bounds: prev disabled at first, next disabled at last
 *   - Keyboard ArrowLeft/ArrowRight/Esc navigation
 *   - Keyboard suppressed in input/textarea/contentEditable targets
 *   - Position null: no position text, both buttons disabled
 *   - Position index null: "— of N" with both buttons disabled
 *   - Export menu: PDF / Word / Markdown each call downloadDocument
 *     with their own format token (#1401 moved them from three buttons into
 *     one Export menu)
 */
import { fireEvent, render, screen, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest'

// ─── Mock heavy sub-components ────────────────────────────────────────────────

vi.mock('../OutlineCount', () => ({
  default: () => <span data-testid="outline-count" />,
}))

vi.mock('../SectionDecision', () => ({
  default: () => <div data-testid="section-decision" />,
}))

vi.mock('../SectionDiff', () => ({
  default: () => <div data-testid="section-diff" />,
}))

// Reads the person's role (needs AuthProvider); covered on its own, not here.
vi.mock('../LinkedEvidenceList', () => ({
  default: () => <div data-testid="doc-linked-evidence" />,
}))

vi.mock('../useResolveSection', () => ({
  useResolveSection: () => ({ mutate: vi.fn(), isPending: false }),
}))

// DOMPurify in jsdom — keep it simple
vi.mock('dompurify', () => ({
  default: { sanitize: (html: string) => html },
}))

// Hoisted so the vi.mock factory below and the tests can share one document.
// The suites here call vi.resetAllMocks(), which strips the factory's
// resolved values, so any test that needs a *loaded* document (rather than the
// breadcrumb, which renders during loading) re-arms getDocument itself.
const { documentFixture } = vi.hoisted(() => ({
  documentFixture: {
    id: 'doc-1',
    title: 'Information Security Policy',
    lifecycle_status: 'draft',
    generation_version: 2,
    catalog_version: '2025.4',
    section_count: 12,
    pending_retirement_count: 0,
    is_stale: false,
    stale_reason: null,
    sections: [],
  },
}))

// documentsApi — return minimal doc + no preview/history
vi.mock('../../../data/documentsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../data/documentsApi')>()
  return {
    ...actual,
    getDocument: vi.fn().mockResolvedValue(documentFixture),
    previewDocument: vi.fn().mockResolvedValue({ html: '<p>body</p>' }),
    getDocumentHistory: vi.fn().mockResolvedValue({ transitions: [], versions: [] }),
    downloadDocument: vi.fn(),
  }
})

// ─── Import after mocks ───────────────────────────────────────────────────────

import DocumentReader, { type DocumentReaderProps } from '../DocumentReader'
import {
  downloadDocument,
  getDocument,
  type DocumentDetail,
} from '../../../data/documentsApi'

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeProps(overrides: Partial<DocumentReaderProps> = {}): DocumentReaderProps {
  return {
    organizationId: 'org-1',
    documentId: 'doc-1',
    documentTitle: 'Information Security Policy',
    position: { index: 1, total: 9 },
    onPrev: vi.fn(),
    onNext: vi.fn(),
    onBack: vi.fn(),
    onEdit: vi.fn(),
    ...overrides,
  }
}

function renderReader(props?: Partial<DocumentReaderProps>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <DocumentReader {...makeProps(props)} />
    </QueryClientProvider>,
  )
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('DocumentReader breadcrumb', () => {
  afterEach(() => vi.resetAllMocks())

  it('renders a "Generated Documents" back link', () => {
    renderReader()
    expect(
      screen.getByRole('button', { name: /generated documents/i }),
    ).toBeInTheDocument()
  })

  it('renders the document name in the breadcrumb', () => {
    renderReader()
    // The breadcrumb shows the doc name (title prop comes via documentTitle or
    // after the query resolves — the title prop is the fast path before the
    // query comes back)
    expect(screen.getByText('Information Security Policy')).toBeInTheDocument()
  })

  it('calls onBack when the back link is clicked', () => {
    const onBack = vi.fn()
    renderReader({ onBack })
    fireEvent.click(screen.getByRole('button', { name: /generated documents/i }))
    expect(onBack).toHaveBeenCalledOnce()
  })
})

describe('DocumentReader pager', () => {
  afterEach(() => vi.resetAllMocks())

  it('shows "2 of 9 documents" position text (1-based)', () => {
    renderReader({ position: { index: 1, total: 9 } })
    expect(screen.getByText('2 of 9 documents')).toBeInTheDocument()
  })

  it('shows "1 of 1 documents" for a single-document list', () => {
    renderReader({ position: { index: 0, total: 1 } })
    expect(screen.getByText('1 of 1 documents')).toBeInTheDocument()
  })

  it('shows "— of N documents" when index is null (doc not in filtered set)', () => {
    renderReader({ position: { index: null, total: 9 } })
    expect(screen.getByText('— of 9 documents')).toBeInTheDocument()
  })

  it('renders no position text when position is null (total unknown)', () => {
    renderReader({ position: null })
    expect(screen.queryByText(/of \d+ documents/)).not.toBeInTheDocument()
  })

  it('fires onPrev when the prev button is clicked', () => {
    const onPrev = vi.fn()
    renderReader({ onPrev, position: { index: 1, total: 9 } })
    fireEvent.click(screen.getByRole('button', { name: /previous document/i }))
    expect(onPrev).toHaveBeenCalledOnce()
  })

  it('fires onNext when the next button is clicked', () => {
    const onNext = vi.fn()
    renderReader({ onNext, position: { index: 1, total: 9 } })
    fireEvent.click(screen.getByRole('button', { name: /next document/i }))
    expect(onNext).toHaveBeenCalledOnce()
  })

  it('disables prev at the first document', () => {
    renderReader({ position: { index: 0, total: 9 } })
    expect(screen.getByRole('button', { name: /previous document/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /next document/i })).not.toBeDisabled()
  })

  it('disables next at the last document', () => {
    renderReader({ position: { index: 8, total: 9 } })
    expect(screen.getByRole('button', { name: /previous document/i })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: /next document/i })).toBeDisabled()
  })

  it('disables both buttons when position is null', () => {
    renderReader({ position: null })
    expect(screen.getByRole('button', { name: /previous document/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /next document/i })).toBeDisabled()
  })

  it('disables both buttons when index is null (not in filtered set)', () => {
    renderReader({ position: { index: null, total: 9 } })
    expect(screen.getByRole('button', { name: /previous document/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /next document/i })).toBeDisabled()
  })
})

describe('DocumentReader keyboard navigation', () => {
  afterEach(() => vi.resetAllMocks())

  it('ArrowLeft fires onPrev', () => {
    const onPrev = vi.fn()
    renderReader({ onPrev, position: { index: 1, total: 9 } })
    act(() => { fireEvent.keyDown(window, { key: 'ArrowLeft' }) })
    expect(onPrev).toHaveBeenCalledOnce()
  })

  it('ArrowRight fires onNext', () => {
    const onNext = vi.fn()
    renderReader({ onNext, position: { index: 1, total: 9 } })
    act(() => { fireEvent.keyDown(window, { key: 'ArrowRight' }) })
    expect(onNext).toHaveBeenCalledOnce()
  })

  it('Escape fires onBack', () => {
    const onBack = vi.fn()
    renderReader({ onBack })
    act(() => { fireEvent.keyDown(window, { key: 'Escape' }) })
    expect(onBack).toHaveBeenCalledOnce()
  })

  it('ArrowRight does NOT fire onNext when focus is in an <input>', () => {
    const onNext = vi.fn()
    renderReader({ onNext, position: { index: 1, total: 9 } })
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    act(() => { fireEvent.keyDown(input, { key: 'ArrowRight' }) })
    // The handler is on window; jsdom routes document key events through window
    // but the target will be the input, so isSuppressed returns true.
    expect(onNext).not.toHaveBeenCalled()
    input.remove()
  })

  it('ArrowRight does NOT fire onNext when focus is in a <textarea>', () => {
    const onNext = vi.fn()
    renderReader({ onNext, position: { index: 1, total: 9 } })
    const ta = document.createElement('textarea')
    document.body.appendChild(ta)
    ta.focus()
    act(() => { fireEvent.keyDown(ta, { key: 'ArrowRight' }) })
    expect(onNext).not.toHaveBeenCalled()
    ta.remove()
  })
})

describe('DocumentReader export menu', () => {
  beforeEach(() => {
    // The action row only exists once the document query resolves, and the
    // fixture is a partial DocumentDetail — the masthead reads title and
    // version, not the merged content.
    vi.mocked(getDocument).mockResolvedValue(documentFixture as unknown as DocumentDetail)
    // The component chains .catch() onto the returned promise, so the mock has
    // to resolve — a bare vi.fn() returns undefined and the click throws.
    vi.mocked(downloadDocument).mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => vi.resetAllMocks())

  it('renders a Word item in the Export menu', async () => {
    renderReader()
    fireEvent.click(await screen.findByRole('button', { name: 'Export' }))
    expect(await screen.findByRole('menuitem', { name: 'Word' })).toBeInTheDocument()
  })

  it('requests the docx format when Word is clicked', async () => {
    renderReader()
    fireEvent.click(await screen.findByRole('button', { name: 'Export' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Word' }))
    expect(downloadDocument).toHaveBeenCalledWith(
      'org-1',
      'doc-1',
      'docx',
      'Information Security Policy',
    )
  })

  it('requests the pdf format when PDF is clicked', async () => {
    renderReader()
    fireEvent.click(await screen.findByRole('button', { name: 'Export' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'PDF' }))
    expect(downloadDocument).toHaveBeenCalledWith(
      'org-1',
      'doc-1',
      'pdf',
      'Information Security Policy',
    )
  })

  it('requests the md format when Markdown is clicked', async () => {
    renderReader()
    fireEvent.click(await screen.findByRole('button', { name: 'Export' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Markdown' }))
    expect(downloadDocument).toHaveBeenCalledWith(
      'org-1',
      'doc-1',
      'md',
      'Information Security Policy',
    )
  })
})

describe('DocumentReader superseded document', () => {
  afterEach(() => vi.resetAllMocks())

  it('says at the top that a superseded document is no longer current', async () => {
    vi.mocked(getDocument).mockResolvedValue({ ...documentFixture, superseded: true } as unknown as DocumentDetail)
    renderReader()
    expect(await screen.findByText('This document is no longer current.')).toBeInTheDocument()
    expect(screen.getAllByText('Superseded').length).toBeGreaterThanOrEqual(2)
  })

  it('names the shape that superseded it and what covers it now', async () => {
    vi.mocked(getDocument).mockResolvedValue({
      ...documentFixture,
      superseded: true,
      superseded_under: 'Compact',
      superseded_by: [
        { key: 'T-DETECT-RESPOND', title: 'Log Review & Incident Response' },
        { key: 'T-RESILIENCE', title: 'Backup & Recovery' },
      ],
    } as unknown as DocumentDetail)
    renderReader()
    const banner = (await screen.findByText('This document is no longer current.')).closest('p')!
    expect(banner.textContent).toContain(
      'Superseded under the Compact shape; now covered by Log Review & Incident Response and Backup & Recovery.',
    )
  })

  it('shows no superseded banner on a current document', async () => {
    vi.mocked(getDocument).mockResolvedValue(documentFixture as unknown as DocumentDetail)
    renderReader()
    await screen.findByRole('heading', { name: 'Information Security Policy' })
    expect(screen.queryByText('This document is no longer current.')).toBeNull()
  })
})
