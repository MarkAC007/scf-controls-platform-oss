// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react'
import { AUDITOR_SIGN_IN_NOTICE, type AuditorSignInNotice } from '../data/authToken'

/**
 * External auditor sign-in, shown on the sign-in page under the organisation's
 * own sign-in button.
 *
 * An external auditor works for another firm, so the organisation's sign-in
 * provider will not admit them. They enter their email address here and are
 * sent a one-time link that signs them in directly. The reply is the same
 * whether or not the address is on an auditor list.
 *
 * When an auditor was sent back here (the link they opened was spent or had
 * expired, or their session ended) the form opens with the reason.
 */

const NOTICE_TEXT: Record<AuditorSignInNotice, string> = {
  link_invalid:
    'That sign-in link has expired or has already been used. Enter your email address to get a new one.',
  session_ended:
    'Your auditor sign-in has ended. Enter your email address to get a new sign-in link.',
}

type Phase = 'idle' | 'sending' | 'sent'

export default function AuditorLinkRequest() {
  const notice = AUDITOR_SIGN_IN_NOTICE
  const [open, setOpen] = useState(!!notice)
  const [email, setEmail] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [validMinutes, setValidMinutes] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const address = email.trim()
    if (!address) return
    setPhase('sending'); setError(null)
    try {
      const res = await fetch('/api/auditor-auth/request-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: address }),
      })
      if (res.status === 429) {
        setError('Too many attempts. Wait a minute, then try again.')
        setPhase('idle')
        return
      }
      if (res.status === 422) {
        setError('Enter a valid email address.')
        setPhase('idle')
        return
      }
      if (!res.ok) {
        setError('The link could not be sent. Try again shortly.')
        setPhase('idle')
        return
      }
      const data = await res.json().catch(() => ({}))
      setValidMinutes(typeof data.valid_minutes === 'number' ? data.valid_minutes : null)
      setPhase('sent')
    } catch {
      setError('The link could not be sent. Check your connection and try again.')
      setPhase('idle')
    }
  }

  if (!open) {
    return (
      <div className="auth-auditor">
        <button type="button" className="auth-link-btn" onClick={() => setOpen(true)}>
          External auditor sign-in
        </button>
      </div>
    )
  }

  return (
    <div className="auth-auditor">
      <div className="auth-auditor-panel">
        <h2 className="auth-auditor-title">External auditor sign-in</h2>
        {phase === 'sent' ? (
          <p className="auth-auditor-text" role="status" style={{ marginBottom: 0 }}>
            If <strong>{email.trim()}</strong> is on an auditor list, a sign-in link is on its way.
            It works once{validMinutes ? ` and for ${validMinutes} minutes` : ''}. Check your junk
            folder if it has not arrived in a few minutes.
          </p>
        ) : (
          <>
            {notice && <p className="auth-auditor-notice" role="alert">{NOTICE_TEXT[notice]}</p>}
            <p className="auth-auditor-text">
              Invited to review an engagement from outside the organisation? Enter the email
              address you were invited on and a sign-in link will be sent to it. No password or
              account is needed.
            </p>
            <form className="auth-auditor-form" onSubmit={submit}>
              <input
                type="email"
                required
                autoComplete="email"
                aria-label="Your email address"
                placeholder="you@yourfirm.com"
                value={email}
                onChange={e => setEmail(e.target.value)}
              />
              <button type="submit" disabled={phase === 'sending' || !email.trim()}>
                {phase === 'sending' ? 'Sending…' : 'Email me a link'}
              </button>
            </form>
            {error && <p className="auth-auditor-error" role="alert">{error}</p>}
          </>
        )}
      </div>
    </div>
  )
}
