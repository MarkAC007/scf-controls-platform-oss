// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Shared authentication-token resolution for all API callers.
 *
 * The platform supports three auth modes, in precedence order:
 *   1. OIDC (VITE_OIDC_ENABLED) — redirect-based flow; id_token is the Bearer.
 *   2. Google (VITE_GOOGLE_AUTH_ENABLED) — legacy implicit-flow access_token.
 *   3. API key (VITE_API_KEY) — self-hosted single-tenant bypass.
 *
 * Every fetch site in the client resolves its Bearer token through
 * getAuthToken() so the mode logic lives in exactly one place.
 */

export const OIDC_ENABLED = import.meta.env.VITE_OIDC_ENABLED === 'true'
export const GOOGLE_AUTH_ENABLED = import.meta.env.VITE_GOOGLE_AUTH_ENABLED === 'true'
export const API_KEY = import.meta.env.VITE_API_KEY || ''

// localStorage keys
const GOOGLE_TOKEN_KEY = 'google_token'
export const OIDC_TOKEN_KEY = 'oidc_token'
export const OIDC_REFRESH_KEY = 'oidc_refresh_handle'
export const OIDC_EXPIRES_KEY = 'oidc_expires_at'

// ---------------------------------------------------------------------------
// External auditor session (emailed-link sign-in)
//
// An external auditor is signed in by the platform itself, not by the
// organisation's sign-in provider, so this session is independent of the
// compiled-in auth mode: it works on OIDC, Google and API-key installs alike.
// While one is stored it is the Bearer for every request.
// ---------------------------------------------------------------------------
const AUDITOR_TOKEN_KEY = 'auditor_session_token'
const AUDITOR_EXPIRES_KEY = 'auditor_session_expires_at'
const AUDITOR_NOTICE_KEY = 'auditor_sign_in_notice'
const AUDITOR_LINK_PARAM = 'auditor_link'

/** Why an auditor was sent back to the sign-in page. */
export type AuditorSignInNotice = 'link_invalid' | 'session_ended'

/** The one-time token carried in the address fragment, if any. */
function readAuditorLinkFromUrl(): string | null {
  const hash = window.location.hash
  if (!hash.includes(`${AUDITOR_LINK_PARAM}=`)) return null
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
  return params.get(AUDITOR_LINK_PARAM) || null
}

/** The stored auditor session token; null when there is none or it has run out. */
export function getAuditorToken(): string | null {
  const token = localStorage.getItem(AUDITOR_TOKEN_KEY)
  if (!token) return null
  const expiresAt = Number(localStorage.getItem(AUDITOR_EXPIRES_KEY) || 0)
  if (expiresAt && Date.now() >= expiresAt) {
    clearAuditorSession()
    return null
  }
  return token
}

export function storeAuditorSession(sessionToken: string, expiresIn: number): void {
  localStorage.setItem(AUDITOR_TOKEN_KEY, sessionToken)
  localStorage.setItem(AUDITOR_EXPIRES_KEY, String(Date.now() + expiresIn * 1000))
}

export function clearAuditorSession(): void {
  localStorage.removeItem(AUDITOR_TOKEN_KEY)
  localStorage.removeItem(AUDITOR_EXPIRES_KEY)
}

// Read once, at load: the token is taken out of the address bar straight away
// (so it is not left in history or copied with the URL), and whether this page
// load is an auditor's is fixed for its lifetime.
const INITIAL_AUDITOR_LINK = readAuditorLinkFromUrl()
if (INITIAL_AUDITOR_LINK) {
  window.history.replaceState({}, '', window.location.pathname + window.location.search)
}

/**
 * True when this page load belongs to an external auditor: it arrived by a
 * sign-in link, or an auditor session is stored. Decides which auth provider
 * mounts, so it is a load-time constant; changing it means reloading the page.
 */
export const AUDITOR_MODE = !!INITIAL_AUDITOR_LINK || !!getAuditorToken()

/**
 * Leave auditor mode and return to the ordinary sign-in page, which shows the
 * reason and the form for a new link.
 */
export function leaveAuditorMode(notice?: AuditorSignInNotice): void {
  clearAuditorSession()
  if (notice) sessionStorage.setItem(AUDITOR_NOTICE_KEY, `${notice}:${Date.now()}`)
  window.location.reload()
}

function takeAuditorSignInNotice(): AuditorSignInNotice | null {
  const raw = sessionStorage.getItem(AUDITOR_NOTICE_KEY)
  if (!raw) return null
  sessionStorage.removeItem(AUDITOR_NOTICE_KEY)
  const [notice, at] = raw.split(':')
  if (Date.now() - Number(at || 0) > 120_000) return null
  return notice === 'link_invalid' || notice === 'session_ended' ? notice : null
}

/**
 * The reason left by leaveAuditorMode for this page load, if any. Read (and
 * cleared) once at load so the sign-in page shows it exactly once.
 */
export const AUDITOR_SIGN_IN_NOTICE: AuditorSignInNotice | null = takeAuditorSignInNotice()

// Set when this page load exchanged a sign-in link (as opposed to resuming a
// stored session). The auditor's first screen uses it to open their engagement.
let arrivedBySignInLink = false

/** True when this page load signed the auditor in from an emailed link. */
export function auditorArrivedByLink(): boolean {
  return arrivedBySignInLink
}

// One exchange per page load, whoever asks: the link works once, and React's
// development double-mount would otherwise spend it and then fail.
let auditorSessionStart: Promise<string | null> | null = null

/**
 * Resolve the auditor session for this page load: exchange the link the page
 * arrived with, or fall back to the stored session. Null when neither works.
 */
export function startAuditorSession(): Promise<string | null> {
  if (auditorSessionStart) return auditorSessionStart
  auditorSessionStart = (async () => {
    if (!INITIAL_AUDITOR_LINK) return getAuditorToken()
    try {
      const res = await fetch('/api/auditor-auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: INITIAL_AUDITOR_LINK }),
      })
      if (!res.ok) {
        // A spent or expired link. An earlier session on this device, if one
        // is still live, is left alone and used.
        return getAuditorToken()
      }
      const data = await res.json()
      storeAuditorSession(data.session_token, data.expires_in)
      arrivedBySignInLink = true
      return data.session_token as string
    } catch {
      return getAuditorToken()
    }
  })()
  return auditorSessionStart
}

/** Read the raw Google token (null unless Google mode is active). */
export function getGoogleToken(): string | null {
  return GOOGLE_AUTH_ENABLED ? localStorage.getItem(GOOGLE_TOKEN_KEY) : null
}

/**
 * Resolve the Bearer token for the active auth mode.
 * An external auditor session, when one is stored, comes first. Otherwise
 * OIDC → oidc_token; Google → google_token || API_KEY; else API_KEY.
 */
export function getAuthToken(): string {
  const auditorToken = getAuditorToken()
  if (auditorToken) return auditorToken
  if (OIDC_ENABLED) {
    return localStorage.getItem(OIDC_TOKEN_KEY) || ''
  }
  return getGoogleToken() || API_KEY
}

/** Clear the stored session for the active mode (OIDC clears all three keys). */
export function clearAuthSession(): void {
  if (OIDC_ENABLED) {
    localStorage.removeItem(OIDC_TOKEN_KEY)
    localStorage.removeItem(OIDC_REFRESH_KEY)
    localStorage.removeItem(OIDC_EXPIRES_KEY)
  } else {
    localStorage.removeItem(GOOGLE_TOKEN_KEY)
  }
}

/** Persist the token trio the backend hands back on callback / refresh. */
export function storeOidcSession(idToken: string, expiresIn: number, refreshHandle: string): void {
  localStorage.setItem(OIDC_TOKEN_KEY, idToken)
  localStorage.setItem(OIDC_REFRESH_KEY, refreshHandle)
  localStorage.setItem(OIDC_EXPIRES_KEY, String(Date.now() + expiresIn * 1000))
}

/** True when the stored OIDC token expires within `withinMs` (default 60s). */
export function isOidcTokenExpiring(withinMs = 60_000): boolean {
  const expiresAt = Number(localStorage.getItem(OIDC_EXPIRES_KEY) || 0)
  if (!expiresAt) return false
  return expiresAt - Date.now() <= withinMs
}

// Single-flight guard so concurrent 401s / mount checks don't stampede refresh.
let refreshInFlight: Promise<string | null> | null = null

/**
 * Exchange the stored refresh_handle for a fresh id_token (rotated handle).
 * Returns the new id_token, or null if refresh is impossible/rejected (in which
 * case the session is cleared). Concurrent callers share one in-flight request.
 */
export function refreshOidcToken(): Promise<string | null> {
  if (!OIDC_ENABLED) return Promise.resolve(null)
  if (refreshInFlight) return refreshInFlight

  refreshInFlight = (async () => {
    const handle = localStorage.getItem(OIDC_REFRESH_KEY)
    if (!handle) return null
    try {
      const res = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_handle: handle }),
      })
      if (!res.ok) {
        // Multi-tab safety: another tab may have already rotated the session
        // while this request was in flight. If the stored handle no longer
        // matches the one we sent, that tab succeeded and wrote a fresh token —
        // treat this failure as success and hand back the current token instead
        // of clearing the (now valid) shared session out from under it.
        const currentHandle = localStorage.getItem(OIDC_REFRESH_KEY)
        if (currentHandle && currentHandle !== handle) {
          return localStorage.getItem(OIDC_TOKEN_KEY)
        }
        // Transient IdP error (backend signals 503): the refresh handle is
        // still valid, so keep the session intact and let the caller retry
        // later rather than logging the user out.
        if (res.status === 503) {
          return null
        }
        // Genuine terminal failure (e.g. 401 with the handle unchanged): the
        // session is dead — clear it.
        clearAuthSession()
        return null
      }
      const data = await res.json()
      storeOidcSession(data.id_token, data.expires_in, data.refresh_handle)
      return data.id_token as string
    } catch {
      // Network error — keep the session; the caller surfaces the failure.
      return null
    }
  })()

  const pending = refreshInFlight
  pending.finally(() => {
    if (refreshInFlight === pending) refreshInFlight = null
  })
  return pending
}
