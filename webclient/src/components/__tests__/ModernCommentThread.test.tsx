// SPDX-License-Identifier: AGPL-3.0-only
/**
 * ModernCommentThread — bench restyle (#1154).
 *
 * What these tests defend:
 *   - by default the thread has a plain h4 heading with the count, because four
 *     of its five mount sites already print a label right above it;
 *   - with header="strip" (the Scoping notes tab) the heading sits in the bench
 *     header strip instead, still as an h4;
 *   - the placeholder is short and the formatting tip prints once, below the box;
 *   - the post button reads in sentence case, "Post comment" / "Post reply";
 *   - the component renders no inline styles of its own, so theme tokens and
 *     dark mode reach every part of it;
 *   - mention markup is still escaped and sanitised: user HTML never becomes
 *     an element, and a valid @[Name] mention and `code` span still render
 *     with theme tokens rather than hard-coded colours;
 *   - a user with an empty id still gets a real avatar tone.
 */
import type { ComponentProps } from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ModernCommentThread } from '../ModernCommentThread'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

import { apiClient } from '../../data/apiClient'
const mockApi = vi.mocked(apiClient)

const ALICE = { id: 'u-alice', email: 'alice@example.com', display_name: 'Alice Smith' }

const COMMENT = {
  id: 'c-1',
  content: 'Looks good <img src=x onerror="alert(1)"> @[Alice Smith] **done** run `npm ci`',
  mentions: [ALICE.id],
  user: ALICE,
  created_at: new Date().toISOString(),
  is_edited: false,
  edited_at: null,
}

function stubApi(comments: unknown[]) {
  mockApi.get.mockImplementation((url: string) => {
    if (url.startsWith('/comments')) return Promise.resolve(comments)
    if (url.includes('/members')) return Promise.resolve([{ user: ALICE }])
    return Promise.resolve([])
  })
}

function renderThread(props: Partial<ComponentProps<typeof ModernCommentThread>> = {}) {
  return render(
    <ModernCommentThread commentableType="control" commentableId="ctl-1" organizationId="org-1" {...props} />,
  )
}

describe('ModernCommentThread', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('has a plain h4 heading by default, a short placeholder and one tip line', async () => {
    stubApi([])
    const { container } = renderThread()

    expect(screen.getByRole('heading', { level: 4, name: 'Comments · 0' })).toBeInTheDocument()
    expect(container.querySelector('.container-header')).toBeNull()

    const box = screen.getByPlaceholderText('Write a comment…')
    expect(box).toHaveClass('comment-thread-input')

    expect(screen.getAllByText(/\*\*bold\*\*/)).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Post comment' })).toHaveClass('btn-primary', 'btn-small')
    expect(screen.queryByRole('button', { name: 'Post Comment' })).toBeNull()
  })

  it('puts the h4 heading in the bench header strip when header="strip"', async () => {
    stubApi([])
    const { container } = renderThread({ header: 'strip' })

    const heading = screen.getByRole('heading', { level: 4, name: 'Comments · 0' })
    expect(heading).toHaveClass('container-title')
    expect(heading.parentElement).toHaveClass('container-header', 'bench-header')
    expect(container.querySelectorAll('h4')).toHaveLength(1)
  })

  it('gives a user with an empty id a real avatar tone', async () => {
    stubApi([{ ...COMMENT, id: 'c-2', user: { ...ALICE, id: '' }, mentions: [] }])
    const { container } = renderThread()
    await screen.findByText('Alice Smith')

    const avatar = container.querySelector('.comment-thread-avatar')
    expect(avatar).toHaveClass('comment-thread-avatar--blue')
    expect(avatar?.className).not.toContain('undefined')
  })

  it('switches the button to "Post reply" when replying', async () => {
    stubApi([COMMENT])
    renderThread()

    fireEvent.click(await screen.findByRole('button', { name: /Reply/ }))
    expect(screen.getByRole('button', { name: 'Post reply' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Post comment' })).toBeNull()
  })

  it('renders no inline style blocks of its own', async () => {
    stubApi([COMMENT])
    const { container } = renderThread()
    await screen.findByText('Alice Smith')
    fireEvent.click(screen.getByRole('button', { name: /Reply/ }))

    // Only the sanitised mention/code spans inside the rendered comment body
    // may carry a style attribute; every element the component builds must not.
    const styled = Array.from(container.querySelectorAll('[style]')).filter(
      (el) => !el.closest('.comment-thread-body'),
    )
    expect(styled).toEqual([])
  })

  it('keeps mention markup escaped and sanitised', async () => {
    stubApi([COMMENT])
    const { container } = renderThread()

    const body = await waitFor(() => {
      const el = container.querySelector('.comment-thread-body')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    await waitFor(() => expect(body.querySelector('span')).not.toBeNull())

    expect(body.querySelector('img')).toBeNull()
    expect(body.querySelector('[onerror]')).toBeNull()
    expect(body).toHaveTextContent('<img src=x')
    expect(body.querySelector('span')).toHaveTextContent('@Alice Smith')
    expect(body.querySelector('strong')).toHaveTextContent('done')
    const code = body.querySelector('code')
    expect(code).not.toBeNull()
    expect(code).toHaveTextContent('npm ci')
    expect(code?.getAttribute('style')).toContain('var(--')
    expect(body.querySelector('span')?.getAttribute('style')).toContain('var(--primary-ink)')
    expect(body.innerHTML).not.toMatch(/#[0-9a-f]{3,6}\b/i)
  })
})

/**
 * Events among the comments (a task's history).
 *
 * What these tests defend:
 *   - events and comments are one list in time order, oldest first;
 *   - an event is a line, not a comment: it is not counted in the heading and
 *     has no Reply, Edit or Delete;
 *   - a person's events carry the avatar tone their comments do, and an event
 *     nobody did carries the neutral one;
 *   - the empty message shows only when there is nothing at all to show;
 *   - the members the thread loads are handed to whoever asked for them.
 */
describe('ModernCommentThread — events among the comments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const at = (day: number) => `2026-11-${String(day).padStart(2, '0')}T10:00:00Z`
  const comment = (id: string, day: number, content: string) => ({
    id, content, mentions: [], user: ALICE, created_at: at(day), is_edited: false, edited_at: null,
  })
  const EVENTS = [
    { id: 'e-status', at: at(12), who: 'Alice Smith', what: 'changed status from Not started to In progress', actorId: ALICE.id },
    { id: 'e-created', at: at(1), who: 'Scheduler', what: 'created this task from the collection schedule' },
    { id: 'e-due', at: at(20), who: 'Alice Smith', what: 'moved the due date from Nov 10, 2026 to Nov 17, 2026', actorId: ALICE.id, via: 'MCP' },
  ]

  it('shows events and comments as one list in time order', async () => {
    stubApi([comment('c-early', 5, 'First note'), comment('c-late', 15, 'Second note')])
    const { container } = renderThread({ events: EVENTS })
    await screen.findByText('Second note')

    const lines = Array.from(container.querySelectorAll('.comment-thread-list > *')).map(node =>
      node.classList.contains('comment-thread-event')
        ? `event: ${node.querySelector('.comment-thread-event-line')!.textContent}`
        : `comment: ${node.querySelector('.comment-thread-body')!.textContent}`,
    )
    expect(lines).toHaveLength(5)
    expect(lines[0]).toMatch(/^event: Scheduler created this task from the collection schedule/)
    expect(lines[1]).toBe('comment: First note')
    expect(lines[2]).toMatch(/^event: Alice Smith changed status from Not started to In progress/)
    expect(lines[3]).toBe('comment: Second note')
    expect(lines[4]).toMatch(/^event: Alice Smith moved the due date from Nov 10, 2026 to Nov 17, 2026/)
  })

  it('an event at the same moment as a comment comes first', async () => {
    stubApi([comment('c-same', 12, 'About that change')])
    const { container } = renderThread({ events: [EVENTS[0]] })
    await screen.findByText('About that change')
    const first = container.querySelector('.comment-thread-list > *') as HTMLElement
    expect(first).toHaveClass('comment-thread-event')
  })

  it('does not count events as comments and gives them no comment actions', async () => {
    stubApi([comment('c-1', 5, 'Only comment')])
    const { container } = renderThread({ events: EVENTS })
    await screen.findByText('Only comment')

    expect(screen.getByRole('heading', { level: 4, name: 'Comments · 1' })).toBeInTheDocument()
    expect(container.querySelectorAll('.comment-thread-item')).toHaveLength(1)
    for (const event of Array.from(container.querySelectorAll('.comment-thread-event'))) {
      expect(event.querySelector('button')).toBeNull()
    }
    expect(screen.getAllByRole('button', { name: /Reply$/ })).toHaveLength(1)
  })

  it('gives a person the avatar tone their comments have, and nobody the neutral one', async () => {
    stubApi([comment('c-1', 5, 'Tone check')])
    const { container } = renderThread({ events: [EVENTS[0], { id: 'e-anon', at: at(2), who: '', what: 'Task created' }] })
    await screen.findByText('Tone check')

    const commentAvatar = container.querySelector('.comment-thread-item .comment-thread-avatar') as HTMLElement
    const tone = Array.from(commentAvatar.classList).find(name => /^comment-thread-avatar--(?!sm$)/.test(name))
    expect(tone).toBeTruthy()

    const [anon, byAlice] = Array.from(container.querySelectorAll('.comment-thread-event'))
    expect(byAlice.querySelector('.comment-thread-avatar')).toHaveClass(tone!)
    expect(byAlice.querySelector('.comment-thread-avatar')).toHaveTextContent('AS')
    expect(anon.querySelector('.comment-thread-avatar')).toHaveClass('comment-thread-avatar--system')
    expect(anon.querySelector('.comment-thread-event-line')!.textContent).toMatch(/^Task created/)
    expect(anon.querySelector('strong')).toBeNull()
  })

  it('marks where a change came from when it was not the web app, and dates each event', async () => {
    stubApi([])
    const { container } = renderThread({ events: [EVENTS[2]] })
    await waitFor(() => expect(container.querySelector('.comment-thread-event')).not.toBeNull())

    expect(container.querySelector('.comment-thread-event-via')).toHaveTextContent('via MCP')
    const time = container.querySelector('.comment-thread-event time') as HTMLElement
    expect(time).toHaveAttribute('datetime', at(20))
    expect(time.textContent).not.toBe('')
  })

  it('shows the empty message only when there are no comments and no events', async () => {
    stubApi([])
    const { rerender } = renderThread({ events: [] })
    expect(await screen.findByText(/No comments yet/)).toBeInTheDocument()

    rerender(
      <ModernCommentThread commentableType="task" commentableId="t-1" organizationId="org-1" events={[EVENTS[0]]} />,
    )
    await waitFor(() => expect(screen.queryByText(/No comments yet/)).toBeNull())
    expect(screen.getByRole('heading', { level: 4, name: 'Comments · 0' })).toBeInTheDocument()
  })

  it('hands the members it loaded to whoever asked', async () => {
    stubApi([])
    const onPeopleLoaded = vi.fn()
    renderThread({ onPeopleLoaded })
    await waitFor(() => expect(onPeopleLoaded).toHaveBeenCalledWith([ALICE]))
  })
})
