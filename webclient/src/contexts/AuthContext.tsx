// SPDX-License-Identifier: AGPL-3.0-only
import { createContext, useContext, useState, useEffect, ReactNode } from 'react'
import { GoogleOAuthProvider } from '@react-oauth/google'
import { getConfig } from '../data/runtimeConfig'
import {
  OIDC_ENABLED,
  OIDC_TOKEN_KEY,
  OIDC_REFRESH_KEY,
  storeOidcSession,
  isOidcTokenExpiring,
  refreshOidcToken,
  clearAuthSession,
  AUDITOR_MODE,
  startAuditorSession,
  leaveAuditorMode,
} from '../data/authToken'
import { clearOrgRoleCache } from '../hooks/orgRoleLookup'

interface User {
  id: string
  email: string
  name: string
  picture?: string
  db_id?: string
  role?: string
  is_platform_admin?: boolean
}

interface AuthContextType {
  user: User | null
  token: string | null
  isAuthenticated: boolean
  authReady: boolean
  /** True when the backend profile carries is_platform_admin — gates the Platform nav/pages */
  isPlatformAdmin: boolean
  /**
   * Gates Settings → Integrations (platform-wide tier-3 credentials, #947).
   * Same as isPlatformAdmin for signed-in principals. API-key mode differs:
   * the static key is auto-granted platform admin by the backend and the
   * Integrations UI is the only credential write path a no-IdP install has,
   * so it stays reachable there while the Platform pages (whose destructive
   * catalog ops refuse the static key) stay hidden. The backend remains the
   * authority: /api/admin/integrations answers 403 for anything less.
   */
  canManageIntegrations: boolean
  login: (credential: string) => void
  logout: () => void
  refreshUserProfile: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

const GOOGLE_AUTH_ENABLED = import.meta.env.VITE_GOOGLE_AUTH_ENABLED === 'true'
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID
// API key used as Bearer token when Google auth is disabled
const API_KEY = import.meta.env.VITE_API_KEY || ''

// Marketing website URL for signup redirects
const MARKETING_WEBSITE_URL = getConfig('MARKETING_WEBSITE_URL') || 'https://scfcontrolsplatform.com'

// Error type for account not provisioned
interface AccountNotProvisionedError {
  error: 'account_not_provisioned'
  message: string
  redirect: string
}

function isAccountNotProvisionedError(data: unknown): data is AccountNotProvisionedError {
  if (typeof data !== 'object' || data === null) return false

  // FastAPI wraps HTTPException detail in a 'detail' field
  // Check both { error: ... } and { detail: { error: ... } } formats
  const errorObj = 'detail' in data && typeof (data as { detail: unknown }).detail === 'object'
    ? (data as { detail: Record<string, unknown> }).detail
    : data as Record<string, unknown>

  return (
    typeof errorObj === 'object' &&
    errorObj !== null &&
    'error' in errorObj &&
    (errorObj as { error: string }).error === 'account_not_provisioned'
  )
}

// Fetch user profile from backend
async function fetchUserProfile(token: string): Promise<User | null> {
  try {
    const response = await fetch('/api/users/me', {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    })

    // Handle 403 - account not provisioned (user hasn't signed up via website)
    if (response.status === 403) {
      try {
        const errorData = await response.json()
        if (isAccountNotProvisionedError(errorData)) {
          console.warn('⚠️ Account not provisioned. Redirecting to website signup...')
          // Clear the invalid token
          localStorage.removeItem('google_token')
          // Redirect to marketing website signup, preserving invite params if present
          const detail = (errorData as { detail?: { redirect?: string } }).detail
          let redirectUrl = detail?.redirect || (errorData as { redirect?: string }).redirect || `${MARKETING_WEBSITE_URL}/signup`
          // Preserve invite params so the user can accept after signup
          const currentParams = new URLSearchParams(window.location.search)
          const inviteParam = currentParams.get('invite')
          const inviteTypeParam = currentParams.get('invite_type')
          if (inviteParam) {
            const url = new URL(redirectUrl)
            url.searchParams.set('invite', inviteParam)
            if (inviteTypeParam) url.searchParams.set('invite_type', inviteTypeParam)
            redirectUrl = url.toString()
          }
          window.location.href = redirectUrl
          throw new Error('REDIRECT_IN_PROGRESS')
        }
      } catch (e) {
        // Re-throw REDIRECT_IN_PROGRESS
        if (e instanceof Error && e.message === 'REDIRECT_IN_PROGRESS') throw e
        // If we can't parse the error, still redirect to signup
        console.warn('⚠️ 403 Forbidden - redirecting to signup')
        localStorage.removeItem('google_token')
        let redirectUrl = `${MARKETING_WEBSITE_URL}/signup`
        const currentParams = new URLSearchParams(window.location.search)
        const inviteParam = currentParams.get('invite')
        const inviteTypeParam = currentParams.get('invite_type')
        if (inviteParam) {
          const url = new URL(redirectUrl)
          url.searchParams.set('invite', inviteParam)
          if (inviteTypeParam) url.searchParams.set('invite_type', inviteTypeParam)
          redirectUrl = url.toString()
        }
        window.location.href = redirectUrl
        throw new Error('REDIRECT_IN_PROGRESS')
      }
    }

    if (!response.ok) {
      console.warn('⚠️ Failed to fetch user profile:', response.status)
      return null
    }

    const data = await response.json()
    console.log('✅ Fetched user profile from backend:', data.email)

    return {
      id: data.google_sub || data.id,
      email: data.email,
      name: data.display_name || data.email?.split('@')[0] || 'User',
      db_id: data.id,
      role: data.role,
      is_platform_admin: data.is_platform_admin === true,
    }
  } catch (error) {
    console.error('❌ Error fetching user profile:', error)
    return null
  }
}

// Decode the claims of a JWT (the OIDC id_token) as a fallback User when the
// backend profile call is unavailable. Returns null for non-JWT tokens.
function decodeJwtClaims(token: string): User | null {
  if (token.split('.').length !== 3) return null
  try {
    const payload = JSON.parse(atob(token.split('.')[1]))
    return {
      id: payload.sub,
      email: payload.email || 'User',
      name: payload.name || payload.email?.split('@')[0] || 'User',
    }
  } catch {
    return null
  }
}

/**
 * OIDC auth provider (redirect-based flow). Mounted instead of the Google
 * provider when VITE_OIDC_ENABLED. The app has no router, so the callback
 * "route" is handled here as a mount-effect path/hash check.
 */
function OidcAuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [authReady, setAuthReady] = useState(false)

  const refreshUserProfile = async () => {
    const currentToken = token || localStorage.getItem(OIDC_TOKEN_KEY)
    if (!currentToken) return
    const profile = await fetchUserProfile(currentToken)
    if (profile) setUser(profile)
  }

  useEffect(() => {
    const initialise = async () => {
      const hash = window.location.hash
      const isCallback =
        window.location.pathname === '/auth/callback' || hash.includes('id_token=')

      let activeToken: string | null = null

      if (isCallback) {
        // Parse the token fragment the backend appended after IdP auth.
        const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
        const idToken = params.get('id_token')
        const expiresIn = Number(params.get('expires_in') || 0)
        const refreshHandle = params.get('refresh_handle') || ''
        if (idToken) {
          storeOidcSession(idToken, expiresIn, refreshHandle)
          activeToken = idToken
        }
        // Scrub the token out of the URL/history before the app renders.
        window.history.replaceState({}, '', '/')
      } else {
        activeToken = localStorage.getItem(OIDC_TOKEN_KEY)
        // Proactively refresh a token that is on the edge of expiry.
        if (activeToken && isOidcTokenExpiring()) {
          const refreshed = await refreshOidcToken()
          if (refreshed) activeToken = refreshed
        }
      }

      if (!activeToken) {
        setAuthReady(true)
        return
      }

      setToken(activeToken)
      setUser({ id: 'loading', email: 'Loading...', name: 'Loading...' })

      try {
        const profile = await fetchUserProfile(activeToken)
        setUser(profile || decodeJwtClaims(activeToken) || { id: 'oidc_user', email: 'User', name: 'User' })
      } catch (e) {
        // fetchUserProfile redirects on 403 account_not_provisioned; halt here.
        if (e instanceof Error && e.message === 'REDIRECT_IN_PROGRESS') return
        console.error('Error during OIDC profile fetch:', e)
      } finally {
        setAuthReady(true)
      }
    }
    initialise()
  }, [])

  // Redirect flow never calls login() from a component, but AuthContextType
  // requires it; keep it functional for completeness.
  const login = async (credential: string) => {
    setToken(credential)
    const profile = await fetchUserProfile(credential)
    if (profile) setUser(profile)
  }

  const logout = () => {
    const handle = localStorage.getItem(OIDC_REFRESH_KEY)
    if (handle) {
      // Best-effort server-side revocation; failures must not block sign-out.
      fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_handle: handle }),
      }).catch(() => {})
    }
    clearAuthSession()
    // The next person to sign in on this tab must not start from this one's role.
    clearOrgRoleCache()
    setToken(null)
    setUser(null)
  }

  const contextValue: AuthContextType = {
    user,
    token,
    isAuthenticated: !!token,
    authReady,
    isPlatformAdmin: user?.is_platform_admin === true,
    canManageIntegrations: user?.is_platform_admin === true,
    login,
    logout,
    refreshUserProfile,
  }

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>
}

/**
 * Auth provider for an external auditor signed in by emailed link. Mounted
 * instead of the install's own provider whenever the page arrived by a
 * sign-in link or an auditor session is stored (AUDITOR_MODE), so it behaves
 * the same on OIDC, Google and API-key installs and never loads the
 * organisation's sign-in provider.
 *
 * When there is no usable session it reloads into the ordinary sign-in page,
 * which explains why and offers a new link.
 */
function AuditorLinkAuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [authReady, setAuthReady] = useState(false)

  const loadProfile = async (sessionToken: string): Promise<'ok' | 'ended' | 'unavailable'> => {
    try {
      const response = await fetch('/api/users/me', {
        headers: { 'Authorization': `Bearer ${sessionToken}`, 'Content-Type': 'application/json' },
      })
      if (response.status === 401) return 'ended'
      if (!response.ok) return 'unavailable'
      const data = await response.json()
      setUser({
        id: data.id,
        email: data.email,
        name: data.display_name || data.email?.split('@')[0] || 'Auditor',
        db_id: data.id,
        is_platform_admin: false,
      })
      return 'ok'
    } catch {
      return 'unavailable'
    }
  }

  useEffect(() => {
    let cancelled = false
    const initialise = async () => {
      const sessionToken = await startAuditorSession()
      if (cancelled) return
      if (!sessionToken) {
        leaveAuditorMode('link_invalid')
        return
      }
      setToken(sessionToken)
      setUser({ id: 'loading', email: 'Loading...', name: 'Loading...' })
      const outcome = await loadProfile(sessionToken)
      if (cancelled) return
      if (outcome === 'ended') {
        leaveAuditorMode('session_ended')
        return
      }
      if (outcome === 'unavailable') {
        setUser({ id: 'auditor', email: '', name: 'External auditor' })
      }
      setAuthReady(true)
    }
    initialise()
    return () => { cancelled = true }
  }, [])

  const logout = () => {
    if (token) {
      // Best-effort server-side sign-out; a failure must not block it here.
      fetch('/api/auditor-auth/logout', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` },
        keepalive: true,
      }).catch(() => {})
    }
    clearOrgRoleCache()
    leaveAuditorMode()
  }

  const contextValue: AuthContextType = {
    user,
    token,
    isAuthenticated: !!token,
    authReady,
    isPlatformAdmin: false,
    canManageIntegrations: false,
    // An auditor signs in by opening a link, never through this.
    login: () => undefined,
    logout,
    refreshUserProfile: async () => { if (token) await loadProfile(token) },
  }

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // An external auditor's session comes before the install's own sign-in mode.
  if (AUDITOR_MODE) {
    return <AuditorLinkAuthProvider>{children}</AuditorLinkAuthProvider>
  }

  // OIDC takes precedence over Google and API-key modes.
  if (OIDC_ENABLED) {
    return <OidcAuthProvider>{children}</OidcAuthProvider>
  }

  // If Google auth is disabled, bypass all authentication UI
  if (!GOOGLE_AUTH_ENABLED) {
    console.log('ℹ️  Google auth disabled, using API key mode')
    const noAuthContextValue: AuthContextType = {
      user: null,
      token: API_KEY || null, // Provide API key so OrganizationContext and other callers can auth
      isAuthenticated: true, // Allow immediate access
      authReady: true,
      // No user profile in API-key mode; destructive catalog ops require a real
      // session anyway, so the platform UI stays hidden here.
      isPlatformAdmin: false,
      // The static key is platform admin server-side; see AuthContextType.
      canManageIntegrations: true,
      login: () => {},
      logout: () => {},
      refreshUserProfile: async () => {}
    }
    return (
      <AuthContext.Provider value={noAuthContextValue}>
        {children}
      </AuthContext.Provider>
    )
  }

  // Google auth enabled - proceed with normal auth flow
  const [user, setUser] = useState<User | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [authReady, setAuthReady] = useState(false)

  // Function to refresh user profile from backend
  const refreshUserProfile = async () => {
    const currentToken = token || localStorage.getItem('google_token')
    if (!currentToken) return

    const profile = await fetchUserProfile(currentToken)
    if (profile) {
      setUser(profile)
    }
  }

  useEffect(() => {
    console.log('🚀 AuthContext initializing...')
    // Check for existing token on mount
    const savedToken = localStorage.getItem('google_token')
    console.log('🔍 Checking localStorage for existing token:', savedToken ? 'FOUND' : 'NOT FOUND')

    if (savedToken) {
      console.log('📦 Found saved token, length:', savedToken.length)
      setToken(savedToken)

      // Set temporary user info while fetching from backend
      setUser({
        id: 'loading',
        email: 'Loading...',
        name: 'Loading...'
      })

      // Fetch actual user profile from backend
      fetchUserProfile(savedToken).then(profile => {
        if (profile) {
          setUser(profile)
        } else {
          // Fallback: Try to decode JWT if possible
          if (savedToken.split('.').length === 3) {
            try {
              const payload = JSON.parse(atob(savedToken.split('.')[1]))
              setUser({
                id: payload.sub,
                email: payload.email || 'Google User',
                name: payload.name || 'Google User'
              })
              console.log('✅ Restored user session from JWT:', payload.email)
            } catch (e) {
              setUser({
                id: 'google_user',
                email: 'Google User',
                name: 'Google User'
              })
            }
          } else {
            setUser({
              id: 'google_user',
              email: 'Google User',
              name: 'Google User'
            })
          }
        }
        setAuthReady(true)
        console.log('✅ AuthContext ready')
      }).catch(e => {
        // If redirect is in progress, browser is navigating - halt execution
        if (e instanceof Error && e.message === 'REDIRECT_IN_PROGRESS') {
          console.log('🔄 Redirect in progress, halting auth initialization')
          return
        }
        console.error('Error during profile fetch:', e)
        setAuthReady(true)
      })
    } else {
      console.log('ℹ️  No saved token found, user must sign in')
      setAuthReady(true)
      console.log('✅ AuthContext ready')
    }
  }, [])

  const login = async (credential: string) => {
    console.log('🔐 Login function called with credential length:', credential.length)

    try {
      // Save token to localStorage
      localStorage.setItem('google_token', credential)
      console.log('✅ Token saved to localStorage')

      // Verify it was saved correctly
      const savedToken = localStorage.getItem('google_token')
      if (savedToken !== credential) {
        console.error('❌ Token save verification failed! Token mismatch.')
        throw new Error('Failed to save authentication token')
      }
      console.log('✅ Token save verified successfully')

      setToken(credential)
      console.log('✅ Token state updated')

      // Set temporary user while fetching profile
      setUser({
        id: 'loading',
        email: 'Loading...',
        name: 'Loading...'
      })

      // Fetch user profile from backend (backend validates token and returns user info)
      const profile = await fetchUserProfile(credential)
      if (profile) {
        setUser(profile)
        console.log('✅ User authenticated:', profile.email)
      } else {
        // Fallback: Try to decode if it's a JWT
        if (credential.split('.').length === 3) {
          try {
            const payload = JSON.parse(atob(credential.split('.')[1]))
            setUser({
              id: payload.sub,
              email: payload.email || 'unknown',
              name: payload.name || 'Google User'
            })
            console.log('✅ User authenticated via Google (JWT):', payload.email)
          } catch (decodeError) {
            console.warn('Token is not a valid JWT, using fallback')
            setUser({
              id: 'google_user',
              email: 'Google User',
              name: 'Google User'
            })
          }
        } else {
          setUser({
            id: 'google_user',
            email: 'Google User',
            name: 'Google User'
          })
        }
      }

      console.log('✅ isAuthenticated should now be true')
    } catch (e) {
      // If redirect is in progress, browser is navigating - halt execution
      if (e instanceof Error && e.message === 'REDIRECT_IN_PROGRESS') {
        console.log('🔄 Redirect in progress, halting login flow')
        return
      }
      console.error('❌ Failed during login:', e)
    }
  }

  const logout = () => {
    localStorage.removeItem('google_token')
    clearOrgRoleCache()
    setToken(null)
    setUser(null)
    console.log('👋 User signed out')
  }

  const contextValue: AuthContextType = {
    user,
    token,
    isAuthenticated: !!token,
    authReady,
    isPlatformAdmin: user?.is_platform_admin === true,
    canManageIntegrations: user?.is_platform_admin === true,
    login,
    logout,
    refreshUserProfile
  }

  // Only require Client ID if Google auth is enabled
  if (GOOGLE_AUTH_ENABLED && !GOOGLE_CLIENT_ID) {
    console.error('❌ VITE_GOOGLE_CLIENT_ID not configured but GOOGLE_AUTH_ENABLED=true')
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100dvh',
        flexDirection: 'column',
        gap: '20px',
        padding: '20px',
        textAlign: 'center'
      }}>
        <h1>Configuration Error</h1>
        <p>Google authentication is enabled but VITE_GOOGLE_CLIENT_ID is not configured.</p>
        <p>Please configure VITE_GOOGLE_CLIENT_ID in webclient/.env or set VITE_GOOGLE_AUTH_ENABLED=false</p>
        <p>See planning/GOOGLE_AUTH_QUICKSTART.md for setup instructions.</p>
      </div>
    )
  }

  return (
    <GoogleOAuthProvider
      clientId={GOOGLE_CLIENT_ID}
      onScriptLoadError={() => console.error('Failed to load Google Script')}
      onScriptLoadSuccess={() => console.log('✅ Google Script loaded successfully')}
      nonce={undefined}
    >
      <AuthContext.Provider value={contextValue}>
        {children}
      </AuthContext.Provider>
    </GoogleOAuthProvider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider')
  }
  return context
}
