// SPDX-License-Identifier: AGPL-3.0-only
/**
 * API Client for CG SCF Backend
 * Handles all HTTP communication with the FastAPI backend
 */

// Use relative URL - will be proxied by frontend service
// In local dev: Vite dev server proxies /api/* to backend:8000
// In production: Nginx proxies /api/* to backend Cloud Run service
const API_BASE_URL = '/api'

// Authentication configuration — token resolution lives in ./authToken
import {
  getAuthToken,
  getAuditorToken,
  leaveAuditorMode,
  getGoogleToken,
  clearAuthSession,
  refreshOidcToken,
  OIDC_ENABLED,
  GOOGLE_AUTH_ENABLED,
  API_KEY,
} from './authToken'
import { getConfigFlag } from './runtimeConfig'

const DEBUG_API = getConfigFlag('DEBUG_API')

// Validate API key configuration.
// OIDC mode carries no API key by design — the Bearer is the id_token — so
// warning about a missing one there is noise on every page load.
if (!OIDC_ENABLED && !GOOGLE_AUTH_ENABLED && !API_KEY) {
  console.error(
    '❌ VITE_API_KEY environment variable is not set!\n' +
    '   Google auth is disabled, so API key is required.\n' +
    '   1. Create a file: webclient/.env\n' +
    '   2. Add: VITE_API_KEY=your-secret-api-key-here\n' +
    '   3. Make sure it matches the API_KEY in your backend .env file\n' +
    '   4. Restart the frontend server'
  )
} else if (GOOGLE_AUTH_ENABLED && !API_KEY) {
  console.log('ℹ️  Google auth enabled, API key is optional (using Google tokens)')
}

// Organization ID is managed via localStorage by OrganizationContext
// This provides persistence across page refreshes and coordination with the context
const ORG_STORAGE_KEY = 'scf_current_org_id'

/**
 * Generic fetch wrapper with error handling and authentication
 * Supports dual authentication: Google OAuth token (priority) or API key (fallback)
 */
export async function apiFetch<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const url = `${API_BASE_URL}${endpoint}`

  const token = getAuthToken()

  // Debug logging (only when VITE_DEBUG_API=true)
  if (DEBUG_API) {
    console.debug(`🔐 API call to ${endpoint}`)
    console.debug(`   OIDC enabled: ${OIDC_ENABLED} | Google auth enabled: ${GOOGLE_AUTH_ENABLED}`)
    console.debug(`   Token last 4 chars: ...${token?.slice(-4) || '[NONE]'}`)
  }

  if (!token) {
    console.warn('⚠️  No authentication token available')
  }

  const buildInit = (bearer: string): RequestInit => ({
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${bearer}`,
      ...options.headers,
    },
  })

  let response = await fetch(url, buildInit(token))

  // OIDC: a 401 may just mean the id_token expired — attempt one silent refresh
  // and retry the request once before treating it as a hard auth failure.
  if (response.status === 401 && OIDC_ENABLED) {
    const refreshed = await refreshOidcToken()
    if (refreshed) {
      response = await fetch(url, buildInit(refreshed))
    }
  }

  if (!response.ok) {
    const errorText = await response.text()
    let errorMessage = `API Error: ${response.status} ${response.statusText}`

    try {
      const errorJson = JSON.parse(errorText)
      const detail = errorJson.detail
      if (typeof detail === 'string') {
        errorMessage = detail
      } else if (Array.isArray(detail)) {
        // FastAPI 422 validation errors: [{loc, msg, type}, ...]
        errorMessage = detail.map((e: { msg?: string }) => e.msg || 'Validation error').join('; ')
      } else if (detail && typeof detail === 'object' && typeof detail.detail === 'string') {
        // Structured cap-exceeded shape: { detail: { detail: "...", cap: "..." } }
        errorMessage = detail.detail
      } else if (detail && typeof detail === 'object' && typeof detail.message === 'string') {
        // Structured refusal shape: { detail: { error: "...", message: "..." } }.
        // Every evidence-storage refusal uses it (api/storage_gate.py), and the
        // message is the only part that says what to do about it — without this
        // branch the user reads "API Error: 409 Conflict" and the remedy is
        // dropped on the floor.
        errorMessage = detail.message
      } else if (typeof errorJson.error === 'string') {
        errorMessage = errorJson.error
      }
    } catch {
      // If error is not JSON, use status text
    }

    // Handle 403 account_not_provisioned specifically - BEFORE generic auth handler
    if (response.status === 403) {
      try {
        const errorJson = JSON.parse(errorText)
        const detail = errorJson.detail || errorJson
        if (detail?.error === 'account_not_provisioned') {
          console.warn('⚠️ Account not provisioned - redirecting to signup')
          clearAuthSession()
          const redirectUrl = detail.redirect || 'https://scfcontrolsplatform.com/signup'
          window.location.href = redirectUrl
          throw new Error('REDIRECT_IN_PROGRESS')
        }
      } catch (parseError) {
        // If redirect is in progress, propagate that error
        if (parseError instanceof Error && parseError.message === 'REDIRECT_IN_PROGRESS') {
          throw parseError
        }
        // Continue to generic handling if parse fails
      }
    }

    // An external auditor's session has ended (it lasts a fixed time, or an
    // admin disabled the auditor). Back to the sign-in page, which says so and
    // offers a new link. Settled here so the install's own sign-in mode, which
    // this session has nothing to do with, is not consulted.
    if (response.status === 401 && getAuditorToken()) {
      leaveAuditorMode('session_ended')
      throw new Error('Your sign-in has ended. Ask for a new sign-in link.')
    }

    // Handle authentication errors.
    // In OIDC and Google mode a 403 is deliberately NOT treated as an auth
    // failure: account_not_provisioned was already handled, so a 403 here is an
    // ordinary RBAC "permission denied" for a signed-in user. Clearing the
    // session on it would sign out a valid user and can loop sign-in → load →
    // 403 → sign-out. Let it fall through to the thrown apiError so the calling
    // component surfaces the permission error. A 503 (Google temporarily
    // unavailable) is likewise not an auth failure and keeps the session.
    const isAuthError = OIDC_ENABLED || GOOGLE_AUTH_ENABLED
      ? response.status === 401
      : response.status === 401 || response.status === 403
    if (isAuthError) {
      // OIDC: refresh was already attempted above; a persistent 401 means
      // the session is dead — clear it and return to the sign-in screen.
      if (OIDC_ENABLED) {
        console.warn('⚠️  OIDC session rejected after refresh, clearing session')
        clearAuthSession()
        window.location.reload()
        throw new Error('Session expired. Please sign in again.')
      }

      // If Google token failed and Google auth is enabled, clear it and trigger re-authentication
      const googleToken = getGoogleToken()
      if (googleToken && GOOGLE_AUTH_ENABLED) {
        // Check if error message indicates token expiration
        const isExpired = errorMessage.toLowerCase().includes('expired') ||
                         errorMessage.toLowerCase().includes('token expired')

        if (isExpired) {
          console.warn('⚠️  Google access token expired (tokens expire after ~1 hour). Please sign in again.')
        } else {
          console.warn('⚠️  Google token invalid or rejected by backend, clearing session')
        }

        clearAuthSession()
        // Trigger page reload to show sign-in screen
        window.location.reload()
        throw new Error('Session expired. Please sign in again.')
      }

      console.error(
        '🔒 Authentication failed!\n' +
        `   Error: ${errorMessage}\n` +
        '   Possible causes:\n' +
        '   • VITE_API_KEY is not set in webclient/.env\n' +
        '   • API key does not match backend API_KEY\n' +
        '   • Backend authentication is not configured\n' +
        '   See FRONTEND_AUTH_SETUP.md for instructions.'
      )
      errorMessage = `Authentication failed: ${errorMessage}. Check console for details.`
    }

    // Preserve the HTTP status on the thrown error so callers can branch on it
    // (e.g. VendorPicker distinguishing 409 duplicate from 403 tier-cap).
    // Additive and backward compatible — existing callers only read `.message`.
    const apiError = new Error(errorMessage) as Error & { status?: number }
    apiError.status = response.status
    throw apiError
  }

  // Handle 204 No Content (e.g. DELETE endpoints) — no body to parse
  if (response.status === 204 || response.headers.get('content-length') === '0') {
    return undefined as T
  }
  return response.json()
}

/**
 * Fire a request and, in OIDC mode, transparently retry once on a 401 after a
 * silent token refresh. `doFetch` receives the Bearer token to use and must
 * build and send the request fresh on each call, so FormData/multipart bodies
 * are re-sent correctly on the retry. Mirrors the 401 → refresh → retry logic
 * baked into apiFetch, for the raw-fetch/upload paths that bypass apiFetch.
 */
async function fetchWithOidcRetry(
  doFetch: (bearer: string) => Promise<Response>
): Promise<Response> {
  let response = await doFetch(getAuthToken())
  if (response.status === 401 && OIDC_ENABLED) {
    const refreshed = await refreshOidcToken()
    if (refreshed) {
      response = await doFetch(refreshed)
    }
  }
  return response
}

/**
 * Raw fetch wrapper that returns the Response object without JSON parsing.
 * Used for endpoints that return binary data (PDF, DOCX, etc.).
 */
async function apiFetchRaw(
  endpoint: string,
  options: RequestInit = {}
): Promise<Response> {
  const url = `${API_BASE_URL}${endpoint}`

  const response = await fetchWithOidcRetry((bearer) =>
    fetch(url, {
      ...options,
      headers: {
        'Authorization': `Bearer ${bearer}`,
        ...options.headers,
      },
    })
  )

  if (!response.ok) {
    const errorText = await response.text()
    let errorMessage = `API Error: ${response.status} ${response.statusText}`

    try {
      const errorJson = JSON.parse(errorText)
      const detail = errorJson.detail
      if (typeof detail === 'string') {
        errorMessage = detail
      } else if (Array.isArray(detail)) {
        errorMessage = detail.map((e: { msg?: string }) => e.msg || 'Validation error').join('; ')
      } else if (detail && typeof detail === 'object' && typeof detail.message === 'string') {
        // Same structured refusal shape as above.
        errorMessage = detail.message
      } else if (typeof errorJson.error === 'string') {
        errorMessage = errorJson.error
      }
    } catch {
      // If error is not JSON, use status text
    }

    throw new Error(errorMessage)
  }

  return response
}

/**
 * Organization API
 */
export interface Organization {
  id: string
  name: string
  slug: string
  created_at: string
  updated_at: string
}

export async function getOrganizations(): Promise<Organization[]> {
  return apiFetch<Organization[]>('/organizations')
}

export async function getOrganization(orgId: string): Promise<Organization> {
  return apiFetch<Organization>(`/organizations/${orgId}`)
}

// Organization Settings
export interface OrganizationSettingsResponse {
  owner_teams: string[]
  is_trust_portal_enabled: boolean
  trust_portal_description: string | null
  /** Organisation metadata rendered into generated document headers.
   *  `name` is persisted to the organizations.name column, not the settings
   *  JSON — it is exposed here so one settings form round-trips both fields. */
  name: string | null
  industry: string | null
  /** Which engine assesses this organisation's evidence. Absent means 'llm'. */
  evidence_assessment_engine?: 'llm' | 'jev_shadow' | 'jev'
  /** Whether collection tasks are minted automatically. Absent means true. */
  auto_task_generation_enabled?: boolean
  /** Organisation profile (PIG R4). Business size picks the matching row of
   *  each control's right-sizing guidance; null means not recorded. */
  business_size?: import('../types').BusinessSizeKey | null
  mission_statement?: string | null
  /** PIG R5: target maturity per SCF domain code; controls inherit their domain's. */
  maturity_targets?: Record<string, import('../types').MaturityLevel>
  /** When the owner of an objective with a logged metric is reminded that the
   *  period's value is not in: once at most this many days of the period
   *  remain. 366 means from the first day of the period. Absent means 14. */
  isms_measurement_reminder_days?: number
}

export async function fetchOrganizationSettings(
  orgId?: string
): Promise<OrganizationSettingsResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<OrganizationSettingsResponse>(
    `/organizations/${orgId}/settings`
  )
}

export async function updateOrganizationSettings(
  orgId: string,
  settings: Partial<OrganizationSettingsResponse>
): Promise<OrganizationSettingsResponse> {
  const updated = await apiFetch<OrganizationSettingsResponse>(
    `/organizations/${orgId}/settings`,
    {
      method: 'PATCH',
      body: JSON.stringify(settings),
    }
  )
  // `name` here is persisted to organizations.name, so the cached organization
  // record from getCurrentOrganization() is now stale.
  clearCurrentOrganizationCache()
  return updated
}

// Assurance policy: what the organisation requires before it trusts a review
export interface AssurancePolicy {
  /** An AI assessment counts towards evidence quality only once a person has approved the evidence. */
  require_evidence_attestation: boolean
  /** The only person who uploaded evidence may not approve it, or decide on its AI assessment. */
  require_reviewer_independence: boolean
}

export async function fetchAssurancePolicy(orgId: string): Promise<AssurancePolicy> {
  return apiFetch<AssurancePolicy>(`/organizations/${orgId}/settings/assurance-policy`)
}

export async function updateAssurancePolicy(
  orgId: string,
  changes: Partial<AssurancePolicy>
): Promise<AssurancePolicy> {
  return apiFetch<AssurancePolicy>(`/organizations/${orgId}/settings/assurance-policy`, {
    method: 'PATCH',
    body: JSON.stringify(changes),
  })
}

// Organization Logo
export interface OrganizationLogoResponse {
  filename: string | null
  content_type: string | null
  size_bytes: number
  updated_at: string | null
}

/**
 * Fetch the organization logo as a Blob (null when no logo is set).
 * Uses raw fetch because apiFetch is JSON-only.
 */
export async function fetchOrganizationLogoBlob(orgId: string): Promise<Blob | null> {
  const response = await fetch(`${API_BASE_URL}/organizations/${orgId}/logo`, {
    headers: { 'Authorization': `Bearer ${getAuthToken()}` },
  })
  if (response.status === 404) return null
  if (!response.ok) {
    throw new Error(`Failed to load organization logo: ${response.status}`)
  }
  return response.blob()
}

/**
 * Upload/replace the organization logo (admin only).
 * Uses raw fetch: multipart bodies must not get a manual Content-Type header.
 */
export async function uploadOrganizationLogo(orgId: string, file: File): Promise<OrganizationLogoResponse> {
  const formData = new FormData()
  formData.append('file', file)
  const response = await fetch(`${API_BASE_URL}/organizations/${orgId}/logo`, {
    method: 'PUT',
    headers: { 'Authorization': `Bearer ${getAuthToken()}` },
    body: formData,
  })
  if (!response.ok) {
    let message = `Logo upload failed: ${response.status}`
    try {
      const body = await response.json()
      if (typeof body.detail === 'string') message = body.detail
    } catch {
      // keep the status message
    }
    throw new Error(message)
  }
  return response.json()
}

export async function deleteOrganizationLogo(orgId: string): Promise<void> {
  await apiFetch<void>(`/organizations/${orgId}/logo`, { method: 'DELETE' })
}

/**
 * Cached resolution of the current organization (issue #811).
 *
 * Nearly every org-scoped function below calls getCurrentOrganization() purely
 * to turn the stored org id into an id it can put in a URL, so a single cold
 * page load fanned out into one identical GET /organizations/{id} per data
 * fetch (five on the Dashboard, three on Control Scoping). These call sites are
 * plain async functions, not hooks, so React Query cannot dedupe them — the
 * cache has to live where the call is made.
 *
 * The promise is stored before it resolves, so concurrent callers share one
 * in-flight request; the TTL bounds staleness for long-lived sessions. Keyed by
 * org id, so switching org never serves the previous org's record.
 */
const CURRENT_ORG_TTL_MS = 60_000
let currentOrgCache: { orgId: string; fetchedAt: number; promise: Promise<Organization> } | null = null

/** Drop the cached current organization, forcing the next read to refetch. */
export function clearCurrentOrganizationCache() {
  currentOrgCache = null
}

/**
 * Get the current organization.
 *
 * Reads from localStorage (managed by OrganizationContext).
 * Falls back to first accessible org if no org is set.
 *
 * @throws Error if no organizations are accessible
 */
export async function getCurrentOrganization(): Promise<Organization> {
  // First check localStorage (set by OrganizationContext)
  let orgId = localStorage.getItem(ORG_STORAGE_KEY)

  if (!orgId) {
    // Fallback: fetch orgs and use first one
    const orgs = await getOrganizations()
    if (orgs.length === 0) {
      throw new Error('No organizations found')
    }
    orgId = orgs[0].id
    // Save to localStorage for persistence
    localStorage.setItem(ORG_STORAGE_KEY, orgId)
  }

  const cached = currentOrgCache
  if (cached && cached.orgId === orgId && Date.now() - cached.fetchedAt < CURRENT_ORG_TTL_MS) {
    return cached.promise
  }

  const requestedOrgId = orgId
  const promise = getOrganization(requestedOrgId).catch((err) => {
    // Never cache a failure: the next caller must be free to retry.
    if (currentOrgCache?.orgId === requestedOrgId) {
      currentOrgCache = null
    }
    throw err
  })
  currentOrgCache = { orgId: requestedOrgId, fetchedAt: Date.now(), promise }
  return promise
}

/**
 * Set the current organization ID.
 *
 * Updates localStorage which is read by OrganizationContext.
 * Prefer using OrganizationContext's switchOrganization() for full context updates.
 */
export function setCurrentOrganization(orgId: string) {
  localStorage.setItem(ORG_STORAGE_KEY, orgId)
  clearCurrentOrganizationCache()
}

/**
 * Every membership row of an organisation, whole — the one place that reads
 * ``GET /organizations/{org_id}/members``.
 *
 * Added for #822 phase 2 because ``member_type`` lives on the membership and
 * both of the older adapters throw the membership away: ``getOrgMembers``
 * returns the nested users and ``getOrgMemberships`` returns ids and roles.
 * A field the API returns perfectly and the client deletes before any
 * component can see it is invisible however good the backend is, so both of
 * those now project from THIS rather than fetching for themselves. There is
 * one URL, one response shape, and one thing to change when the payload grows
 * a field again.
 *
 * ``member_type`` is defaulted, not assumed: a server that has not shipped the
 * column yet returns rows without it, and the honest reading of a missing
 * label is "internal" — the value the column's own server default gives every
 * existing row.
 */
export async function getOrgMemberSummaries(
  orgId: string
): Promise<import('../types').OrgMemberSummary[]> {
  const rows = await apiFetch<Array<Record<string, any>>>(
    `/organizations/${orgId}/members`
  )
  return rows.map(row => ({
    id: String(row.id),
    organization_id: String(row.organization_id ?? orgId),
    user_id: String(row.user_id),
    role: String(row.role),
    member_type:
      row.member_type === 'external_contractor' ? 'external_contractor' : 'internal',
    joined_at: row.joined_at,
    user: (row.user ?? null) as import('../types').UserSimple | null,
  }))
}

/**
 * Get all members of an organization, returned as UserSimple[].
 *
 * A projection of ``getOrgMemberSummaries``: the nested user objects, with the
 * membership around them — role, ``member_type``, joined date — discarded.
 * That is the right shape for the pickers that consume it, which name a
 * person and nothing else. Anything that needs to say something ABOUT the
 * membership must not widen this return type to smuggle it through: use
 * ``getOrgMemberSummaries``, or the ``useOrgMemberTypes`` lookup, so that a
 * per-organisation label cannot be mistaken for a property of the user.
 */
export async function getOrgMembers(orgId: string): Promise<import('../types').UserSimple[]> {
  const members = await getOrgMemberSummaries(orgId)
  return members
    .map(m => m.user)
    .filter((user): user is import('../types').UserSimple => user !== null)
}

/**
 * Set a member's role, their ``member_type``, or both (#822 phase 2).
 *
 * Query parameters, matching the endpoint's existing ``?role=`` rather than
 * inventing a body for it. Both are optional and only what is passed is sent,
 * so changing somebody's ``member_type`` cannot silently rewrite their role
 * back to whatever the client last happened to render.
 *
 * Requires org admin. The server is the boundary and answers 403 on its own;
 * hiding the control from non-admins is a courtesy on top of that refusal,
 * never instead of it.
 */
export async function updateOrgMember(
  orgId: string,
  userId: string,
  changes: { role?: string; member_type?: import('../types').MemberType }
): Promise<void> {
  const params = new URLSearchParams()
  if (changes.role) params.set('role', changes.role)
  if (changes.member_type) params.set('member_type', changes.member_type)
  if (params.toString() === '') return
  await apiFetch<unknown>(
    `/organizations/${orgId}/members/${userId}?${params.toString()}`,
    { method: 'PATCH', body: JSON.stringify({}) }
  )
}

/**
 * Scoped Controls API
 * Note: Migrated from CCF to SCF in v4.0.0. scf_id replaces ccf_id.
 */
export interface ScopedControl {
  id: string
  organization_id: string
  scf_id: string
  selected: boolean
  selection_reason?: string | null
  out_of_scope_justification?: string | null
  scope_override?: 'include' | 'exclude' | null
  scope_override_reason?: string | null
  scope_override_set_at?: string | null
  scope_override_set_by?: string | null
  implementation_status?: string | null
  priority?: string | null
  owner?: string | null
  assigned_to?: string | null
  maturity_level?: string | null
  target_maturity_override?: import('../types').MaturityLevel | null
  target_maturity_reason?: string | null
  target_date?: string | null
  completion_date?: string | null
  implementation_notes?: string | null
  related_documentation?: Record<string, any> | null
  custom_fields?: Record<string, any> | null
  created_at: string
  updated_at: string
  // SCF v4 fields
  control_weighting?: number | null
  validation_cadence?: string | null
  nist_csf_function?: string | null
  control_question?: string | null
  pptdf_people?: boolean | null
  pptdf_process?: boolean | null
  pptdf_technology?: boolean | null
  pptdf_data?: boolean | null
  pptdf_facility?: boolean | null
}

export interface ScopedControlInput {
  scf_id: string
  selected?: boolean
  selection_reason?: string | null
  implementation_status?: string | null
  priority?: string | null
  owner?: string | null
  assigned_to?: string | null
  maturity_level?: string | null
  target_date?: string | null
  completion_date?: string | null
  implementation_notes?: string | null
  related_documentation?: Record<string, any> | null
  custom_fields?: Record<string, any> | null
  // SCF v4 fields
  control_weighting?: number | null
  validation_cadence?: string | null
  nist_csf_function?: string | null
  control_question?: string | null
}

export async function getScopedControls(orgId?: string): Promise<ScopedControl[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<ScopedControl[]>(`/organizations/${orgId}/scoped-controls`)
}

export async function getScopedControl(scfId: string, orgId?: string): Promise<ScopedControl> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<ScopedControl>(`/organizations/${orgId}/scoped-controls/${scfId}`)
}

export async function createOrUpdateScopedControl(
  control: ScopedControlInput,
  orgId?: string
): Promise<ScopedControl> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<ScopedControl>(
    `/organizations/${orgId}/scoped-controls`,
    {
      method: 'POST',
      body: JSON.stringify(control),
    }
  )
}

export async function deleteScopedControl(scfId: string, orgId?: string): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/scoped-controls/${scfId}`,
    { method: 'DELETE' }
  )
}

/**
 * Batch Scoped Controls API
 * Applies multiple create/update operations in a single transaction.
 */
export interface BatchScopedControlOperation {
  scf_id: string
  selected?: boolean
  implementation_status?: string
  selection_reason?: string
  /**
   * The ORGANISATION's own maturity setting, L0 through L5.
   *
   * Not to be confused with the catalogue's recommended levels, which arrive
   * on the listing as `cmm_maturity` and are read-only guidance. Writing one
   * where the other is meant corrupts data while appearing to work.
   */
  maturity_level?: string
}

export interface BatchScopedControlResponse {
  updated: number
  created: number
  failed: number
  errors: string[]
  controls: ScopedControl[]
}

export async function batchUpdateScopedControls(
  operations: BatchScopedControlOperation[],
  orgId?: string
): Promise<BatchScopedControlResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<BatchScopedControlResponse>(
    `/organizations/${orgId}/scoped-controls/batch`,
    {
      method: 'POST',
      body: JSON.stringify({ operations }),
    }
  )
}

/**
 * Bulk Scope by Framework API
 * Adds all controls mapped to specified framework(s) to the organization's scope.
 * Operation is ADDITIVE ONLY - existing scoped controls are never modified.
 */
export interface BulkScopeFrameworkRequest {
  frameworks: string[]
  selection_reason?: string
}

export interface BulkScopeFrameworkResponse {
  success: boolean
  added: number
  updated: number
  skipped: number
  total: number
  frameworks_processed: string[]
  message: string
}

export async function bulkScopeByFramework(
  request: BulkScopeFrameworkRequest,
  orgId?: string
): Promise<BulkScopeFrameworkResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<BulkScopeFrameworkResponse>(
    `/organizations/${orgId}/scoped-controls/bulk-scope-framework`,
    {
      method: 'POST',
      body: JSON.stringify(request),
    }
  )
}

/**
 * Bulk Unscope by Framework API
 * Removes controls mapped to specified framework(s) from scope, but only if
 * they have no overlap with other in-scope frameworks.
 */
export interface BulkUnscopeFrameworkRequest {
  frameworks: string[]
  removal_reason?: string
  /** What to do with tracked evidence whose only in-scope requirers leave scope.
   *  'keep' (default) reports it; 'untrack' switches tracking off and closes its
   *  open tasks as won't-do. Files and history are never touched. */
  orphan_evidence_action?: 'keep' | 'untrack'
}

export interface BulkUnscopeFrameworkResponse {
  success: boolean
  removed: number
  protected: number
  already_out_of_scope: number
  total: number
  protected_by: Record<string, number>
  frameworks_processed: string[]
  message: string
  orphaned_evidence: string[]
  open_tasks_affected: number
  orphan_evidence_action: 'keep' | 'untrack'
  untracked_evidence: number
  tasks_closed: number
}

export async function bulkUnscopeByFramework(
  request: BulkUnscopeFrameworkRequest,
  orgId?: string
): Promise<BulkUnscopeFrameworkResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<BulkUnscopeFrameworkResponse>(
    `/organizations/${orgId}/scoped-controls/bulk-unscope-framework`,
    {
      method: 'POST',
      body: JSON.stringify(request),
    }
  )
}

/**
 * Reset Scope API
 * Removes ALL controls from scope. Destructive operation requiring admin role.
 */
export interface ResetScopeResponse {
  success: boolean
  removed: number
  message: string
}

export async function resetAllScope(
  orgId?: string
): Promise<ResetScopeResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<ResetScopeResponse>(
    `/organizations/${orgId}/scoped-controls/reset-scope`,
    {
      method: 'POST',
    }
  )
}

export type ScopeOverrideAction = 'include' | 'exclude' | 'inherit'

export async function setControlScopeOverride(
  orgId: string,
  scfId: string,
  action: ScopeOverrideAction,
  reason?: string,
): Promise<ScopedControl> {
  return apiFetch<ScopedControl>(
    `/organizations/${orgId}/scoped-controls/${encodeURIComponent(scfId)}/scope-override`,
    {
      method: 'PUT',
      body: JSON.stringify({ action, reason }),
    },
  )
}

export interface FrameworkScopeSummaryItem {
  id: string
  name: string
  family: string
  mapped_control_count: number
  in_scope_count: number
  missing_count: number
  coverage_percentage: number
  expected_additions: number
  active: boolean
  partial: boolean
  /** In-scope controls by implementation status; absent from older backends. */
  status_counts?: FrameworkStatusCounts
  source?: string | null
  selected_at?: string | null
  selected_by?: string | null
  /** PIG R2: why the framework is in scope; null when unclassified. */
  basis?: ObligationBasis | null
  obligation_type?: ObligationType | null
  obligation_source?: string | null
}

/** PIG R2: a mandatory (MCR) or discretionary (DSR) obligation. */
export type ObligationBasis = 'mcr' | 'dsr'
export type ObligationType = 'statutory' | 'regulatory' | 'contractual' | 'discretionary'

export interface FrameworkStatusCounts {
  implemented: number
  in_progress: number
  at_risk: number
  not_started: number
}

export interface FrameworkScopeSummaryResponse {
  total: number
  selected_count: number
  /** In-scope controls by obligation basis; absent from older backends. */
  basis_counts?: { mcr: number; dsr: number; unclassified: number }
  frameworks: FrameworkScopeSummaryItem[]
}

export interface FrameworkScopePreview {
  operation: 'add' | 'remove'
  frameworks: string[]
  mapped_controls: string[]
  new_controls: string[]
  already_covered: string[]
  shared_with_active_frameworks: string[]
  individual_inclusions: string[]
  explicitly_excluded: string[]
  controls_leaving_scope: string[]
  /** Remove only: tracked evidence left with no in-scope control requiring it. */
  orphaned_evidence: string[]
  open_tasks_affected: number
  /** Remove only: in-scope controls whose basis weakens; to_basis null = unclassified or leaving scope. */
  basis_downgrades?: { scf_id: string; from_basis: ObligationBasis | null; to_basis: ObligationBasis | null }[]
}

export interface FrameworkBasisRequest {
  basis: ObligationBasis | null
  obligation_type: ObligationType | null
  obligation_source: string | null
}

/** PIG R2: record why a scoped framework is in scope. Admin only; replaces all three fields. */
export async function setFrameworkBasis(
  orgId: string,
  frameworkId: string,
  body: FrameworkBasisRequest,
): Promise<FrameworkScopeSummaryItem> {
  return apiFetch<FrameworkScopeSummaryItem>(
    `/organizations/${orgId}/framework-scoping/${encodeURIComponent(frameworkId)}/basis`,
    { method: 'PUT', body: JSON.stringify(body) },
  )
}

/** PIG R2: override one control's derived basis with a reason; ``basis: null`` clears it. Admin only. */
export async function setControlBasisOverride(
  orgId: string,
  scfId: string,
  basis: ObligationBasis | null,
  reason: string | null,
): Promise<ScopedControl> {
  return apiFetch<ScopedControl>(
    `/organizations/${orgId}/scoped-controls/${encodeURIComponent(scfId)}/basis-override`,
    { method: 'PUT', body: JSON.stringify({ basis, reason }) },
  )
}

/** PIG R5: set one control's target maturity, replacing its domain's; a level
 *  needs a reason, and `level: null` clears the override so it inherits again. */
export async function setControlTargetMaturity(
  orgId: string,
  scfId: string,
  level: import('../types').MaturityLevel | null,
  reason: string | null,
): Promise<ScopedControl> {
  return apiFetch<ScopedControl>(
    `/organizations/${orgId}/scoped-controls/${encodeURIComponent(scfId)}/target-maturity`,
    { method: 'PUT', body: JSON.stringify({ level, reason }) },
  )
}

/** PIG R6: override whether one control is material, with a reason (admin
 *  only). `material: null` returns it to its catalogue weighting; when that
 *  makes it not material the reason is still required. */
export async function setControlMateriality(
  orgId: string,
  scfId: string,
  material: boolean | null,
  reason: string | null,
): Promise<ScopedControl> {
  return apiFetch<ScopedControl>(
    `/organizations/${orgId}/scoped-controls/${encodeURIComponent(scfId)}/materiality`,
    { method: 'PUT', body: JSON.stringify({ material, reason }) },
  )
}

export async function fetchFrameworkScopeSummary(
  orgId: string,
): Promise<FrameworkScopeSummaryResponse> {
  return apiFetch<FrameworkScopeSummaryResponse>(
    `/organizations/${orgId}/framework-scoping`,
  )
}

export async function previewFrameworkScopeChange(
  orgId: string,
  operation: 'add' | 'remove',
  frameworks: string[],
): Promise<FrameworkScopePreview> {
  return apiFetch<FrameworkScopePreview>(
    `/organizations/${orgId}/framework-scoping/preview`,
    {
      method: 'POST',
      body: JSON.stringify({ operation, frameworks }),
    },
  )
}

/**
 * Scoped Controls Stats API
 * Server-side aggregated counts for the stats bar
 */
export interface ScopedControlStatsResponse {
  total_controls: number
  in_scope: number
  implemented: number
  not_started: number
  in_progress: number
  not_applicable: number
  at_risk: number
  deferred: number
  ready_for_review: number
  monitored: number
}

export async function fetchScopedControlStats(
  orgId?: string
): Promise<ScopedControlStatsResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<ScopedControlStatsResponse>(
    `/organizations/${orgId}/scoped-controls/stats`
  )
}

/**
 * Paginated Scoped Controls API
 * Server-side filtering and pagination for Control Scoping page
 */
export interface ScopedControlWithCatalog {
  scf_id: string
  scf_domain: string
  scoped_control_id?: string | null
  priority?: string | null
  out_of_scope_justification?: string | null
  scope_override?: 'include' | 'exclude' | null
  scope_override_reason?: string | null
  scope_override_set_at?: string | null
  /** PIG R2: effective obligation basis; null when unclassified. */
  obligation_basis?: ObligationBasis | null
  /** Whether a per-control override or a classified framework decided the basis. */
  basis_source?: 'override' | 'framework' | null
  basis_override_reason?: string | null
  /** PIG R5: the effective target — this control's override, else its domain's;
   *  null when neither has one, and always null on a control with no scope record. */
  target_maturity?: import('../types').MaturityLevel | null
  /** Whether the control's own override or its domain's target set it. */
  target_source?: 'control' | 'domain' | null
  /** The override's reason; null unless `target_source` is 'control'. */
  target_maturity_reason?: string | null
  /** PIG R6: whether the control is material — its override, else catalogue
   *  weighting 10. Resolved for every row, scoped or not. */
  material?: boolean
  /** Whether the control's own override or its catalogue weighting decided it. */
  material_source?: 'control' | 'weighting' | null
  /** The override's reason; null unless `material_source` is 'control'. */
  material_reason?: string | null
  control_name: string
  control_description: string
  control_question?: string | null
  validation_cadence?: string | null
  control_weighting?: number | null
  nist_csf_function?: string | null
  evidence_requests: string[]
  framework_mappings: Record<string, string[]>
  // Scoping status
  is_scoped: boolean
  selected: boolean
  implementation_status?: string | null
  selection_reason?: string | null
  /** The org's own maturity setting; null when never set. Not `cmm_maturity`. */
  maturity_level?: string | null
  // Extended data
  pptdf_applicability: {
    people: boolean
    process: boolean
    technology: boolean
    data: boolean
    facility: boolean
  }
  cmm_maturity: {
    level_0?: string | null
    level_1?: string | null
    level_2?: string | null
    level_3?: string | null
    level_4?: string | null
    level_5?: string | null
  }
  business_size_guidance: {
    micro_small?: string | null
    small?: string | null
    medium?: string | null
    large?: string | null
    enterprise?: string | null
  }
  scrm_focus: {
    tier1_strategic: boolean
    tier2_operational: boolean
    tier3_tactical: boolean
  }
  risk_threat_mapping: {
    risk_codes: string[]
    threat_codes: string[]
  }
}

export interface PaginatedScopedControlsResponse {
  total: number
  limit: number
  offset: number
  controls: ScopedControlWithCatalog[]
}

export interface ScopedControlsPageParams {
  limit?: number
  offset?: number
  scope_status?: 'in_scope' | 'out_of_scope' | 'all'
  search?: string
  domain?: string
  csf_function?: string
  control_weighting?: number
  framework?: string
  /**
   * Narrow to controls an owning team is assigned to (#822 phase 3).
   *
   * Matches ANY assigned team, not accountable-only, which is the same
   * semantics ``matchesTeamFilters`` applies in the browser — so turning this
   * on changes what the filter reaches, not what it means.
   */
  team_id?: string
  /**
   * Narrow to controls assigned to ANY team the caller belongs to (#1052).
   *
   * INTERSECTS with ``team_id``: both are ANDed server-side, so picking a team
   * the caller is not on returns nothing rather than widening back out. A
   * caller on no team gets an empty list, never the whole organisation.
   */
  my_teams?: boolean
  /**
   * Narrow to controls owned by any team under one business function.
   *
   * The API resolves the function through the assignment tables, so pass the
   * function id straight through; do not expand it to its teams here.
   */
  function_id?: string
  /**
   * Narrow to controls whose ACCOUNTABLE team's primary owner is internal
   * staff or an external contractor (#822 phase 2).
   *
   * Note the difference from ``team_id`` above, which matches any assigned
   * team: this one is accountable-only, because the question it answers is
   * "who is answerable for this" and a merely-consulted team is not. The API
   * resolves the chain — accountable team, its primary owner, that person's
   * membership — so pass the member type straight through.
   */
  accountable_owner_type?: import('../types').MemberType
  /** PIG R2: narrow to one obligation basis; ``unclassified`` means neither. */
  basis?: ObligationBasis | 'unclassified'
  /** PIG R6: true for material controls only, false for the rest. */
  material?: boolean
  /** PIG R6: ``weighting`` puts material controls first, then the heaviest. */
  sort?: 'scf_id' | 'weighting'
}

export async function fetchScopedControlsPage(
  params: ScopedControlsPageParams = {},
  orgId?: string
): Promise<PaginatedScopedControlsResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }

  const queryParams = new URLSearchParams()
  if (params.limit) queryParams.set('limit', params.limit.toString())
  if (params.offset) queryParams.set('offset', params.offset.toString())
  if (params.scope_status) queryParams.set('scope_status', params.scope_status)
  if (params.search) queryParams.set('search', params.search)
  if (params.domain) queryParams.set('domain', params.domain)
  if (params.csf_function) queryParams.set('csf_function', params.csf_function)
  if (params.control_weighting !== undefined) queryParams.set('control_weighting', params.control_weighting.toString())
  if (params.framework) queryParams.set('framework', params.framework)
  if (params.team_id) queryParams.set('team_id', params.team_id)
  if (params.my_teams) queryParams.set('my_teams', 'true')
  if (params.function_id) queryParams.set('function_id', params.function_id)
  if (params.accountable_owner_type) {
    queryParams.set('accountable_owner_type', params.accountable_owner_type)
  }
  if (params.basis) queryParams.set('basis', params.basis)
  if (params.material !== undefined) queryParams.set('material', String(params.material))
  if (params.sort) queryParams.set('sort', params.sort)

  const queryString = queryParams.toString()
  const endpoint = `/organizations/${orgId}/scoped-controls-paginated${queryString ? `?${queryString}` : ''}`

  return apiFetch<PaginatedScopedControlsResponse>(endpoint)
}

/**
 * Evidence Tracking API
 */
export interface EvidenceTracking {
  id: string
  organization_id: string
  evidence_id: string
  is_tracked?: boolean | null
  method_of_collection?: string | null
  collecting_system?: string | null
  assigned_user_id?: string | null
  owner_user_id?: string | null
  assigned_user?: { id: string; email: string; display_name?: string | null } | null
  owner_user?: { id: string; email: string; display_name?: string | null } | null
  frequency?: string | null
  comments?: string | null
  maturity_level?: string | null
  created_at: string
  updated_at: string
}

export interface EvidenceTrackingInput {
  evidence_id: string
  is_tracked?: boolean | null
  method_of_collection?: string | null
  collecting_system?: string | null
  /**
   * Send a user id to assign, null to unassign, or omit the key entirely to
   * leave the current assignee untouched. The API distinguishes all three
   * (`exclude_unset`), which matters because this endpoint is called with the
   * whole tracking object on every single field edit.
   */
  assigned_user_id?: string | null
  owner_user_id?: string | null
  frequency?: string | null
  comments?: string | null
  maturity_level?: string | null
}

/**
 * Optional owning-team narrowing for the evidence list (#822 phase 3).
 *
 * Same semantics as the controls list and as ``matchesTeamFilters``: ANY
 * assigned team, accountable or consulted, not accountable-only.
 */
export interface EvidenceTrackingFilters {
  team_id?: string
  function_id?: string
  /**
   * Narrow to evidence assigned to ANY team the caller belongs to (#1052).
   * Same meaning and same INTERSECT-with-``team_id`` rule as the controls
   * list's parameter of the same name.
   */
  my_teams?: boolean
  /**
   * Accountable team's primary owner is internal or a contractor (#822 phase
   * 2). Same meaning as the controls list's parameter of the same name, so the
   * two lists answer one question one way.
   */
  accountable_owner_type?: import('../types').MemberType
}

export async function getEvidenceTracking(
  orgId?: string,
  filters: EvidenceTrackingFilters = {}
): Promise<EvidenceTracking[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  const params = new URLSearchParams()
  if (filters.team_id) params.set('team_id', filters.team_id)
  if (filters.my_teams) params.set('my_teams', 'true')
  if (filters.function_id) params.set('function_id', filters.function_id)
  if (filters.accountable_owner_type) {
    params.set('accountable_owner_type', filters.accountable_owner_type)
  }
  const query = params.toString()
  return apiFetch<EvidenceTracking[]>(
    `/organizations/${orgId}/evidence-tracking${query ? `?${query}` : ''}`
  )
}

export async function createOrUpdateEvidenceTracking(
  tracking: EvidenceTrackingInput,
  orgId?: string
): Promise<EvidenceTracking> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<EvidenceTracking>(
    `/organizations/${orgId}/evidence-tracking`,
    {
      method: 'POST',
      body: JSON.stringify(tracking),
    }
  )
}

/**
 * One item's worth of a bulk edit. `evidence_id` names the row; every other key
 * is optional and, per the API's `exclude_unset`, an omitted key leaves that
 * field alone. That is what makes "set the frequency on 40 items" safe: it does
 * not also blank their assignees.
 */
export interface BatchEvidenceTrackingOperation extends EvidenceTrackingInput {}

export interface BatchEvidenceTrackingResponse {
  updated: number
  created: number
  failed: number
  /** One message per failed operation. Partial success is the normal case. */
  errors: string[]
  evidence: EvidenceTracking[]
}

/**
 * Apply the same edit to many tracking rows in one request.
 *
 * One request, not N: the endpoint runs the whole batch in a single transaction
 * and reports per-operation failures rather than dying on the first one, so a
 * bulk edit where three rows are refused still lands the other thirty-seven and
 * can say which three. Firing N single-row requests instead would produce N
 * round trips, N task-generation passes, and no coherent answer to "what
 * happened?".
 *
 * Max 500 operations per request (enforced server-side).
 */
export async function batchUpdateEvidenceTracking(
  operations: BatchEvidenceTrackingOperation[],
  orgId?: string
): Promise<BatchEvidenceTrackingResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<BatchEvidenceTrackingResponse>(
    `/organizations/${orgId}/evidence-tracking/batch`,
    {
      method: 'POST',
      body: JSON.stringify({ operations }),
    }
  )
}

/**
 * Systems Registry API
 */
import type {
  System,
  SystemInput,
  SystemUpdate,
  SystemType,
  SystemStatus,
  SystemEvidenceCapability,
  CapabilityInput,
  CapabilityUpdate,
  EvidenceSuggestionsResponse,
  EvidenceGapsResponse,
  FrameworkReadinessRequest,
  FrameworkReadinessResponse,
  RiskCodesFile,
} from '../types'

export async function getSystems(orgId?: string): Promise<System[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<System[]>(`/organizations/${orgId}/systems`)
}

export async function getSystemsFiltered(
  filters: { system_type?: SystemType; status?: SystemStatus; vendor_id?: string },
  orgId?: string
): Promise<System[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  const params = new URLSearchParams()
  if (filters.system_type) params.append('system_type', filters.system_type)
  if (filters.status) params.append('status', filters.status)
  if (filters.vendor_id) params.append('vendor_id', filters.vendor_id)
  const queryString = params.toString()
  return apiFetch<System[]>(`/organizations/${orgId}/systems${queryString ? `?${queryString}` : ''}`)
}

export async function getSystem(systemId: string, orgId?: string): Promise<System> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<System>(`/organizations/${orgId}/systems/${systemId}`)
}

export async function getSystemByName(name: string, orgId?: string): Promise<System> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<System>(`/organizations/${orgId}/systems/by-name/${encodeURIComponent(name)}`)
}

export async function createSystem(system: SystemInput, orgId?: string): Promise<System> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<System>(
    `/organizations/${orgId}/systems`,
    {
      method: 'POST',
      body: JSON.stringify(system),
    }
  )
}

export async function updateSystem(
  systemId: string,
  updates: SystemUpdate,
  orgId?: string
): Promise<System> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<System>(
    `/organizations/${orgId}/systems/${systemId}`,
    {
      method: 'PATCH',
      body: JSON.stringify(updates),
    }
  )
}

export async function deleteSystem(systemId: string, orgId?: string): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/systems/${systemId}`,
    { method: 'DELETE' }
  )
}

/**
 * System Catalog API (systems knowledge catalog — template picker)
 */
export async function getSystemCatalogTemplates(
  params?: { search?: string; systemType?: string }
): Promise<import('../types').SystemCatalogTemplate[]> {
  const qs = new URLSearchParams()
  if (params?.search) qs.set('search', params.search)
  if (params?.systemType) qs.set('system_type', params.systemType)
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return apiFetch<import('../types').SystemCatalogTemplate[]>(`/system-catalog${suffix}`)
}

export async function generateSystemRecipes(
  systemId: string,
  orgId?: string
): Promise<{ status: string }> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<{ status: string }>(
    `/organizations/${orgId}/systems/${systemId}/generate-recipes`,
    { method: 'POST' }
  )
}

export async function getRecipeGenerationStatus(
  systemId: string,
  orgId?: string
): Promise<import('../types').RecipeGenerationStatus> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<import('../types').RecipeGenerationStatus>(
    `/organizations/${orgId}/systems/${systemId}/generate-recipes/status`
  )
}

/**
 * System Evidence Capabilities API
 */
export async function getSystemCapabilities(
  systemId: string,
  orgId?: string
): Promise<SystemEvidenceCapability[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<SystemEvidenceCapability[]>(
    `/organizations/${orgId}/systems/${systemId}/capabilities`
  )
}

export async function createCapability(
  systemId: string,
  capability: CapabilityInput,
  orgId?: string
): Promise<SystemEvidenceCapability> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<SystemEvidenceCapability>(
    `/organizations/${orgId}/systems/${systemId}/capabilities`,
    {
      method: 'POST',
      body: JSON.stringify(capability),
    }
  )
}

export async function updateCapability(
  systemId: string,
  capabilityId: string,
  updates: CapabilityUpdate,
  orgId?: string
): Promise<SystemEvidenceCapability> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<SystemEvidenceCapability>(
    `/organizations/${orgId}/systems/${systemId}/capabilities/${capabilityId}`,
    {
      method: 'PATCH',
      body: JSON.stringify(updates),
    }
  )
}

export async function deleteCapability(
  systemId: string,
  capabilityId: string,
  orgId?: string
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/systems/${systemId}/capabilities/${capabilityId}`,
    { method: 'DELETE' }
  )
}

export async function getSystemsForEvidence(
  evidenceId: string,
  orgId?: string
): Promise<SystemEvidenceCapability[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<SystemEvidenceCapability[]>(
    `/organizations/${orgId}/evidence-capabilities/${encodeURIComponent(evidenceId)}`
  )
}

export async function getAllCapabilities(orgId?: string): Promise<SystemEvidenceCapability[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<SystemEvidenceCapability[]>(`/organizations/${orgId}/evidence-capabilities`)
}

/**
 * Evidence Collection Suggestions API
 */
export async function getEvidenceSuggestions(
  evidenceId: string,
  orgId?: string,
  options?: { systemId?: string; maturityLevel?: string; includeAlternatives?: boolean }
): Promise<EvidenceSuggestionsResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  const params = new URLSearchParams()
  if (options?.systemId) params.set('system_id', options.systemId)
  if (options?.maturityLevel) params.set('maturity_level', options.maturityLevel)
  if (options?.includeAlternatives) params.set('include_alternatives', 'true')
  const qs = params.toString()
  return apiFetch<EvidenceSuggestionsResponse>(
    `/organizations/${orgId}/evidence/${encodeURIComponent(evidenceId)}/suggestions${qs ? `?${qs}` : ''}`
  )
}

/**
 * Recipe Feedback API
 */
export async function submitRecipeFeedback(
  evidenceId: string,
  feedback: import('../types').RecipeFeedbackCreate,
  orgId?: string
): Promise<{ id: string; feedback_type: string; maturity_level: string; created_at: string }> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch(
    `/organizations/${orgId}/evidence/${encodeURIComponent(evidenceId)}/recipe-feedback`,
    { method: 'POST', body: JSON.stringify(feedback) }
  )
}

/**
 * Evidence Gap Analysis API
 */
export async function getEvidenceGaps(orgId?: string): Promise<EvidenceGapsResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<EvidenceGapsResponse>(`/organizations/${orgId}/evidence-gaps`)
}

/**
 * Framework Readiness API
 * Calculates readiness scores using: Readiness = (40% × Implementation) + (60% × Evidence)
 */
export async function getFrameworkReadiness(
  request: FrameworkReadinessRequest,
  orgId?: string
): Promise<FrameworkReadinessResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<FrameworkReadinessResponse>(
    `/organizations/${orgId}/framework-readiness`,
    {
      method: 'POST',
      body: JSON.stringify(request),
    }
  )
}

/**
 * Generic API client for new endpoints (assignments, comments, tasks, notifications)
 */
export const apiClient = {
  async get<T = any>(endpoint: string): Promise<T> {
    return apiFetch<T>(endpoint, { method: 'GET' })
  },

  async post<T = any>(endpoint: string, data: any): Promise<T> {
    return apiFetch<T>(endpoint, {
      method: 'POST',
      body: JSON.stringify(data)
    })
  },

  async patch<T = any>(endpoint: string, data: any): Promise<T> {
    return apiFetch<T>(endpoint, {
      method: 'PATCH',
      body: JSON.stringify(data)
    })
  },

  async delete<T = any>(endpoint: string): Promise<T> {
    return apiFetch<T>(endpoint, { method: 'DELETE' })
  }
}

/**
 * Version / Update API (GET /api/version)
 *
 * The response is tiered by caller:
 * - Anonymous / non-admin callers get only a coarse liveness signal:
 *   { platform: { api_version }, status: "ok" } — no precise version, catalog,
 *   or update object.
 * - Platform admins additionally get platform.version, catalog.*, the `update`
 *   object (populated by the update poller) and the image `build` stamp.
 *
 * Every admin-only field is optional so the coarse shape still type-checks and
 * consumers can degrade gracefully instead of rendering "undefined".
 */
export interface VersionUpdateInfo {
  check_enabled: boolean
  installed_version?: string
  latest_version?: string
  update_available?: boolean | null
  breaking?: boolean
  release_url?: string
  summary?: string
  min_upgradable_version?: string
  skip_blocked?: boolean
  last_checked?: string | null
  status?: string
}

export interface VersionInfo {
  platform: {
    version?: string
    api_version: string
    git_commit?: string | null
  }
  catalog?: {
    version: string
    controls_count: number
    evidence_count: number
    interface_count: number
  }
  environment?: string
  update?: VersionUpdateInfo
  build?: { build_stamp?: string } | null
  status?: string
}

/**
 * Consultant Portal API
 *
 * NOTE: Consultant endpoints require Google OAuth authentication.
 * API key authentication is not supported for consultant features.
 */
import type { ClientSummary, ConsultantInvite, ConsultantProfile } from '../types'

export interface ConsultantDashboardResponse {
  profile: ConsultantProfile
  metrics: {
    total_clients: number
    active_clients: number
    pending_invites: number
    total_controls_across_clients: number
    implemented_controls_across_clients: number
    average_framework_readiness: number
    controls_by_status: Record<string, number>
    recent_activity: Array<{
      type: string
      scf_id: string
      organization_id: string
      status: string
      updated_at: string
    }>
  }
  clients: ClientSummaryBackend[]
}

export interface ClientSummaryBackend {
  id: string
  organization_id: string
  organization_name: string
  organization_slug: string
  role: string
  status: string
  linked_at: string
  metrics: {
    total_controls: number
    implemented_controls: number
    in_progress_controls: number
    at_risk_controls: number
    total_evidence: number
    tracked_evidence: number
    framework_readiness: number
  }
}

export interface ConsultantInviteBackend {
  id: string
  email: string
  organization_name: string
  organization_id: string | null
  invited_by_email?: string
  invited_by_name?: string
  status: string
  invite_token: string | null
  expires_at: string
  created_at: string
}

/**
 * Response from /consultant/check endpoint
 */
export interface ConsultantStatusResponse {
  is_consultant: boolean
  profile_id: string | null
  is_active: boolean
  has_consultant_subscription: boolean
  reason: string | null
}

/**
 * Check if the current user is registered as a consultant.
 * This does NOT auto-provision - it's safe to call for any user.
 */
export async function checkConsultantStatus(): Promise<ConsultantStatusResponse> {
  return apiFetch<ConsultantStatusResponse>('/consultant/check')
}

/**
 * @deprecated Self-registration removed. Consultant profiles are provisioned via website sync.
 * This endpoint returns 410 Gone from the backend.
 */
export async function registerAsConsultant(_companyName?: string): Promise<never> {
  throw new Error('Self-registration has been removed. Consultant profiles are provisioned via the marketing website.')
}

/**
 * Create a client organisation for the consultant.
 * The org is created with awaiting_admin=true until an admin user accepts the invite.
 */
export async function createClientOrganisation(orgName: string): Promise<{ id: string; name: string; slug: string; awaiting_admin: boolean }> {
  return apiFetch<{ id: string; name: string; slug: string; awaiting_admin: boolean }>('/consultant/clients/organisations', {
    method: 'POST',
    body: JSON.stringify({ name: orgName })
  })
}

/**
 * Invite an admin user to a pre-created client organisation.
 */
export async function inviteOrgAdmin(
  orgId: string,
  email: string,
  message?: string
): Promise<ConsultantInviteBackend> {
  return apiFetch<ConsultantInviteBackend>(`/consultant/clients/${orgId}/invite-admin`, {
    method: 'POST',
    body: JSON.stringify({ email, message })
  })
}

/**
 * Backend response for consultant profile
 */
export interface ConsultantProfileResponse {
  id: string
  user_id: string
  company_name: string | null
  is_active: boolean
  max_clients: number
  active_client_count: number
  created_at: string
  updated_at: string
}

/**
 * Get consultant dashboard data including profile, metrics, and client list
 */
export async function getConsultantDashboard(): Promise<ConsultantDashboardResponse> {
  return apiFetch<ConsultantDashboardResponse>('/consultant/dashboard')
}

/**
 * Get list of client organisations for the consultant
 */
export async function getConsultantClients(
  offset: number = 0,
  limit: number = 50,
  includeMetrics: boolean = true
): Promise<ClientSummaryBackend[]> {
  const params = new URLSearchParams({
    offset: offset.toString(),
    limit: limit.toString(),
    include_metrics: includeMetrics.toString()
  })
  return apiFetch<ClientSummaryBackend[]>(`/consultant/clients?${params}`)
}

/**
 * Get list of pending invitations
 */
export async function getConsultantInvites(
  status?: string
): Promise<ConsultantInviteBackend[]> {
  const params = new URLSearchParams()
  if (status) params.set('status', status)
  const queryString = params.toString()
  return apiFetch<ConsultantInviteBackend[]>(`/consultant/invites${queryString ? `?${queryString}` : ''}`)
}

/**
 * Create a new client invitation
 */
export async function createConsultantInvite(
  email: string,
  organizationName: string,
  message?: string
): Promise<ConsultantInviteBackend> {
  return apiFetch<ConsultantInviteBackend>('/consultant/clients/invite', {
    method: 'POST',
    body: JSON.stringify({
      email,
      organization_name: organizationName,
      message
    })
  })
}

/**
 * Cancel a pending invitation
 */
export async function cancelConsultantInvite(inviteId: string): Promise<{ success: boolean; message: string }> {
  return apiFetch<{ success: boolean; message: string }>(`/consultant/invites/${inviteId}`, {
    method: 'DELETE'
  })
}

/** What an organisation delete reports back. */
export interface OrganizationDeleteResponse {
  success: boolean
  message: string
  organization_id: string
  evidence_files_deleted: number
  storage_objects_failed: number
}

/**
 * The confirmation every organisation delete must carry. The backend refuses
 * the request unless `confirm_name` equals the organisation's exact name and
 * `acknowledge_data_loss` is literally true — both routes below share it.
 */
function organizationDeleteBody(confirmName: string): RequestInit {
  return {
    method: 'DELETE',
    body: JSON.stringify({ confirm_name: confirmName, acknowledge_data_loss: true }),
  }
}

/**
 * Delete a client organisation and ALL of its data from the consultant portal.
 * Requires an active consultant relationship with the organisation.
 */
export async function deleteConsultantClientOrganisation(
  orgId: string,
  confirmName: string
): Promise<OrganizationDeleteResponse> {
  return apiFetch<OrganizationDeleteResponse>(
    `/consultant/clients/${orgId}/organisation`,
    organizationDeleteBody(confirmName)
  )
}

/**
 * Transform backend client response to frontend ClientSummary format
 */
export function transformClientSummary(client: ClientSummaryBackend): ClientSummary {
  const metrics = client.metrics || {
    total_controls: 0,
    implemented_controls: 0,
    in_progress_controls: 0,
    at_risk_controls: 0,
    total_evidence: 0,
    tracked_evidence: 0,
    framework_readiness: 0
  }

  return {
    organization_id: client.organization_id,
    organization_name: client.organization_name,
    framework_readiness_percent: metrics.framework_readiness,
    controls_implemented: metrics.implemented_controls,
    controls_total: metrics.total_controls,
    controls_in_progress: metrics.in_progress_controls,
    controls_at_risk: metrics.at_risk_controls,
    evidence_tracked: metrics.tracked_evidence,
    evidence_total: metrics.total_evidence,
    last_activity_date: client.linked_at, // Use linked_at as fallback
    primary_framework: undefined, // Not provided by backend
    status: client.status,
  }
}

/**
 * Transform backend invite response to frontend ConsultantInvite format
 */
export function transformConsultantInvite(invite: ConsultantInviteBackend): ConsultantInvite {
  return {
    id: invite.id,
    email: invite.email,
    organization_name: invite.organization_name,
    organization_id: invite.organization_id || undefined,
    invited_by_email: invite.invited_by_email || '',
    invited_by_name: invite.invited_by_name,
    status: invite.status as 'pending' | 'accepted' | 'expired' | 'cancelled',
    created_at: invite.created_at,
    expires_at: invite.expires_at
  }
}

// =============================================================================
// Invite Acceptance (for clients receiving invitations)
// =============================================================================

/**
 * Invite preview response from backend
 */
export interface InvitePreviewResponse {
  organization_name: string
  consultant_name: string | null
  consultant_email: string
  expires_at: string
  is_expired: boolean
  status: 'pending' | 'accepted' | 'expired' | 'cancelled'
}

/**
 * Accept invite response from backend
 */
export interface AcceptInviteResponse {
  success: boolean
  message: string
  organization: {
    id: string
    name: string
    slug: string
    created_at: string
    updated_at: string
  }
}

/**
 * Get invitation preview details (PUBLIC - no auth required)
 * Used to show invite details before the user signs in
 */
export async function getInvitePreview(token: string): Promise<InvitePreviewResponse> {
  const url = `${API_BASE_URL}/consultant/invites/${token}/preview`

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
    },
  })

  if (!response.ok) {
    const errorText = await response.text()
    let errorMessage = `API Error: ${response.status} ${response.statusText}`

    try {
      const errorJson = JSON.parse(errorText)
      errorMessage = errorJson.detail || errorJson.error || errorMessage
    } catch {
      // Use default error message
    }

    throw new Error(errorMessage)
  }

  return response.json()
}

/**
 * Accept an invitation and create the organisation
 * Requires authentication
 */
export async function acceptConsultantInvite(token: string): Promise<AcceptInviteResponse> {
  return apiFetch<AcceptInviteResponse>(`/consultant/invites/${token}/accept`, {
    method: 'POST'
  })
}

// =============================================================================
// Organisation Member Invitation API
// =============================================================================

/**
 * Organisation invite preview response
 */
export interface OrgInvitePreviewResponse {
  organization_name: string
  inviter_name: string | null
  inviter_email: string | null
  role: string
  expires_at: string
  is_expired: boolean
  status: 'pending' | 'accepted' | 'expired' | 'cancelled'
}

/**
 * Where the invitee stands in the identity provider (#984).
 *
 *   provisioned  — they have an IdP account (created by this invite, or
 *                  already present before it).
 *   not_in_idp   — no IdP account exists; they cannot sign in yet.
 *   external     — the install uses a BYO identity provider, which owns the
 *                  account lifecycle. The platform neither creates nor knows.
 *
 * Absent/null means the backend predates #984 or provisioning is switched off:
 * read it as "nothing to say", never as a failure.
 */
export type OrgInviteIdpStatus = 'provisioned' | 'not_in_idp' | 'external'

/**
 * Organisation invite response (from create/list)
 */
export interface OrgInviteResponse {
  id: string
  organization_id: string
  organization_name: string
  email: string
  role: string
  /**
   * What acceptance will grant (#822 phase 2). On the response as well as the
   * request, so a pending invite can say which it is without an admin having
   * to accept it to find out — the read path for an invite, exactly as the
   * badge is the read path for a membership.
   *
   * Optional: a backend without the field omits it, and a missing label reads
   * as 'internal', the default the column itself would apply.
   */
  member_type?: import('../types').MemberType
  status: string
  invite_token: string | null
  /**
   * One-time temporary password for the IdP account this invite just created
   * (#984). Present ONLY on the create response, and only when an account was
   * actually created — null when one already existed, when a BYO provider owns
   * the account, or when provisioning is off.
   *
   * The list endpoint never carries it. It is displayed once, in the invite
   * modal's success state, and is never persisted anywhere on the client.
   */
  idp_temporary_password?: string | null
  /** Where the invitee stands in the IdP. Safe to show in a list. */
  idp_status?: OrgInviteIdpStatus | null
  expires_at: string
  created_at: string
}

/**
 * Organisation invite list response
 */
export interface OrgInviteListResponse {
  invites: OrgInviteResponse[]
  total: number
}

/**
 * Get organisation invite preview (PUBLIC - no auth required)
 */
export async function getOrgInvitePreview(token: string): Promise<OrgInvitePreviewResponse> {
  const url = `${API_BASE_URL}/org-invites/${token}/preview`

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
    },
  })

  if (!response.ok) {
    const errorText = await response.text()
    let errorMessage = `API Error: ${response.status} ${response.statusText}`

    try {
      const errorJson = JSON.parse(errorText)
      errorMessage = errorJson.detail || errorJson.error || errorMessage
    } catch {
      // Use default error message
    }

    throw new Error(errorMessage)
  }

  return response.json()
}

/**
 * Accept an organisation invite (requires authentication)
 */
export async function acceptOrgInvite(token: string): Promise<AcceptInviteResponse> {
  return apiFetch<AcceptInviteResponse>(`/org-invites/${token}/accept`, {
    method: 'POST'
  })
}

/**
 * List organisation invites (requires admin role)
 */
export async function getOrgInvites(orgId: string, status?: string): Promise<OrgInviteListResponse> {
  const params = status ? `?status=${status}` : ''
  return apiFetch<OrgInviteListResponse>(`/organizations/${orgId}/invites${params}`)
}

/**
 * Cancel an organisation invite (requires admin role)
 */
export async function cancelOrgInvite(orgId: string, inviteId: string): Promise<{ message: string }> {
  return apiFetch<{ message: string }>(`/organizations/${orgId}/invites/${inviteId}`, {
    method: 'DELETE'
  })
}

// =============================================================================
// Risk Assessment API
// =============================================================================

import type {
  RiskAssessment,
  RiskAssessmentInput,
  RiskAssessmentUpdate,
  RiskMatrixResponse,
  RiskSummaryResponse,
  TreatmentStatus,
  RiskLevel,
  CustomRiskDefinition,
  CustomRiskCreate,
  CustomRiskUpdate,
  RiskAcceptanceRequest,
} from '../types'

/**
 * Get all risk assessments for an organisation
 */
export async function getRiskAssessments(
  filters?: {
    treatment_status?: TreatmentStatus
    risk_level?: RiskLevel
    category?: string
  },
  orgId?: string
): Promise<RiskAssessment[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  const params = new URLSearchParams()
  if (filters?.treatment_status) params.append('treatment_status', filters.treatment_status)
  if (filters?.risk_level) params.append('risk_level', filters.risk_level)
  if (filters?.category) params.append('category', filters.category)
  const queryString = params.toString()
  return apiFetch<RiskAssessment[]>(
    `/organizations/${orgId}/risk-assessments${queryString ? `?${queryString}` : ''}`
  )
}

/**
 * Get a single risk assessment by risk code
 */
export async function getRiskAssessment(
  riskCode: string,
  orgId?: string
): Promise<RiskAssessment> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RiskAssessment>(
    `/organizations/${orgId}/risk-assessments/${encodeURIComponent(riskCode)}`
  )
}

/**
 * Create or update a risk assessment (upsert)
 */
export async function createOrUpdateRiskAssessment(
  assessment: RiskAssessmentInput,
  orgId?: string
): Promise<RiskAssessment> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RiskAssessment>(
    `/organizations/${orgId}/risk-assessments`,
    {
      method: 'POST',
      body: JSON.stringify(assessment),
    }
  )
}

/**
 * Partially update a risk assessment
 */
export async function updateRiskAssessment(
  riskCode: string,
  updates: RiskAssessmentUpdate,
  orgId?: string
): Promise<RiskAssessment> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RiskAssessment>(
    `/organizations/${orgId}/risk-assessments/${encodeURIComponent(riskCode)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(updates),
    }
  )
}

/**
 * Delete a risk assessment
 */
export async function deleteRiskAssessment(
  riskCode: string,
  orgId?: string
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/risk-assessments/${encodeURIComponent(riskCode)}`,
    { method: 'DELETE' }
  )
}

/**
 * Accept a risk, or renew its acceptance (PIG R7). Requires org admin; the
 * server records the caller as the approver, so no approver is sent.
 */
export async function acceptRisk(
  riskCode: string,
  body: RiskAcceptanceRequest,
  orgId: string
): Promise<RiskAssessment> {
  return apiFetch<RiskAssessment>(
    `/organizations/${orgId}/risk-assessments/${encodeURIComponent(riskCode)}/acceptance`,
    {
      method: 'PUT',
      body: JSON.stringify(body),
    }
  )
}

/**
 * Withdraw a risk's acceptance; the risk returns to 'analysed'. Requires org admin.
 */
export async function withdrawRiskAcceptance(
  riskCode: string,
  orgId: string
): Promise<RiskAssessment> {
  return apiFetch<RiskAssessment>(
    `/organizations/${orgId}/risk-assessments/${encodeURIComponent(riskCode)}/acceptance`,
    { method: 'DELETE' }
  )
}

// =============================================================================
// Custom Risk Definitions API
// =============================================================================

/**
 * List custom risk definitions for an organisation
 */
export async function getCustomRiskDefinitions(
  orgId?: string
): Promise<CustomRiskDefinition[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<CustomRiskDefinition[]>(
    `/organizations/${orgId}/custom-risks`
  )
}

/**
 * Create a custom risk definition
 */
export async function createCustomRisk(
  data: CustomRiskCreate,
  orgId?: string
): Promise<CustomRiskDefinition> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<CustomRiskDefinition>(
    `/organizations/${orgId}/custom-risks`,
    {
      method: 'POST',
      body: JSON.stringify(data),
    }
  )
}

/**
 * Update a custom risk definition
 */
export async function updateCustomRiskDefinition(
  riskCode: string,
  data: CustomRiskUpdate,
  orgId?: string
): Promise<CustomRiskDefinition> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<CustomRiskDefinition>(
    `/organizations/${orgId}/custom-risks/${encodeURIComponent(riskCode)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(data),
    }
  )
}

/**
 * Delete a custom risk definition and its assessment
 */
export async function deleteCustomRisk(
  riskCode: string,
  orgId?: string
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/custom-risks/${encodeURIComponent(riskCode)}`,
    { method: 'DELETE' }
  )
}

/**
 * Add a control link to a custom risk
 */
export async function addCustomRiskControl(
  riskCode: string,
  scfId: string,
  orgId?: string,
  documentId?: string | null
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/custom-risks/${encodeURIComponent(riskCode)}/controls`,
    {
      method: 'POST',
      // A link with a document records the custom risk as an exception
      // against that standard (PIG R7).
      body: JSON.stringify(documentId ? { scf_id: scfId, document_id: documentId } : { scf_id: scfId }),
    }
  )
}

/** One control link on a custom risk, with the standard's document if any. */
export interface CustomRiskControlLink {
  scf_id: string
  document_id: string | null
}

/**
 * The control links of a custom risk, each with its supporting document.
 * Unlike controls-for-risk, this lists every link, scoped or not.
 */
export async function getCustomRiskControlLinks(
  riskCode: string,
  orgId: string
): Promise<CustomRiskControlLink[]> {
  const data = await apiFetch<{ links?: CustomRiskControlLink[] }>(
    `/organizations/${orgId}/custom-risks/${encodeURIComponent(riskCode)}/controls`
  )
  return data.links ?? []
}

/**
 * Set or clear (null) the supporting document on a custom risk's control
 * link. The server requires document_id in the body, so it is always sent.
 */
export async function setCustomRiskControlDocument(
  riskCode: string,
  scfId: string,
  documentId: string | null,
  orgId: string
): Promise<void> {
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/custom-risks/${encodeURIComponent(riskCode)}/controls/${encodeURIComponent(scfId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ document_id: documentId }),
    }
  )
}

/**
 * Remove a control link from a custom risk
 */
export async function removeCustomRiskControl(
  riskCode: string,
  scfId: string,
  orgId?: string
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/custom-risks/${encodeURIComponent(riskCode)}/controls/${encodeURIComponent(scfId)}`,
    { method: 'DELETE' }
  )
}

/**
 * Get the 5x5 risk matrix data
 */
export async function getRiskMatrix(
  matrixType: 'inherent' | 'residual' = 'inherent',
  orgId?: string
): Promise<RiskMatrixResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RiskMatrixResponse>(
    `/organizations/${orgId}/risk-matrix?matrix_type=${matrixType}`
  )
}

/**
 * Get risk summary statistics
 */
export async function getRiskSummary(orgId?: string): Promise<RiskSummaryResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RiskSummaryResponse>(`/organizations/${orgId}/risk-summary`)
}

// =============================================================================
// Risk Profile Configuration API
// =============================================================================

import type { RiskProfile, RiskProfileUpdate } from '../types'
import type {
  Vendor,
  VendorInput,
  VendorUpdate as VendorUpdateType,
  VendorAssessment,
  VendorCertification,
  VendorCertificationInput,
  VendorStatus,
  VendorCriticality,
} from '../types'

/**
 * Get the organisation's risk profile (auto-creates with defaults if missing)
 */
export async function getRiskProfile(orgId?: string): Promise<RiskProfile> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RiskProfile>(`/organizations/${orgId}/risk-profile`)
}

/**
 * Update the organisation's risk profile
 */
export async function updateRiskProfile(
  data: RiskProfileUpdate,
  orgId?: string
): Promise<RiskProfile> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RiskProfile>(
    `/organizations/${orgId}/risk-profile`,
    {
      method: 'PUT',
      body: JSON.stringify(data),
    }
  )
}

/**
 * Reset the organisation's risk profile to defaults
 */
export async function resetRiskProfile(orgId?: string): Promise<RiskProfile> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RiskProfile>(
    `/organizations/${orgId}/risk-profile/reset`,
    { method: 'POST' }
  )
}

// =============================================================================
// Risk-Control Catalog Mappings API
// =============================================================================

/**
 * Response from get risks for control endpoint
 */
export interface RisksForControlResponse {
  scf_id: string
  catalog_risk_codes: string[]
  assessments: RiskAssessment[]
}

/** Where a risk→control link came from: the SCF catalogue, the organisation, or (pre-guard) both. */
export type RiskLinkSource = 'catalog' | 'org' | 'both'

/**
 * Scoped control info returned in controls-for-risk response
 */
export interface ScopedControlForRisk {
  scf_id: string
  control_name: string
  implementation_status: string | null
  priority: string | null
  target_date: string | null
  catalog_status?: string | null
  retired_in_version?: string | null
  superseded_by?: string | null
  source?: RiskLinkSource
  /** The publisher's rating of the catalogue link ('likely' | 'possible'), null for org links. */
  rating?: string | null
}

/**
 * Response from get controls for risk endpoint
 */
export interface ControlsForRiskResponse {
  risk_code: string
  total_catalog_controls: number
  /** Likely → Possible → organisation-only, then by control id. */
  catalog_control_ids: string[]
  sources?: Record<string, RiskLinkSource>
  ratings?: Record<string, string>
  scoped_controls: ScopedControlForRisk[]
}

/** The SCF Risk Catalog the server holds (empty until loaded). */
export async function getRiskCatalog(): Promise<RiskCodesFile> {
  return apiFetch<RiskCodesFile>('/catalog/risks')
}

/** The SCF Threat Catalog, same shape. */
export async function getThreatCatalog(): Promise<RiskCodesFile> {
  return apiFetch<RiskCodesFile>('/catalog/threats')
}

/**
 * Get risk codes and assessments linked to a specific control.
 * Returns catalog risk codes from SCF mappings plus org-specific assessments.
 */
export async function getRisksForControl(
  scfId: string,
  orgId?: string
): Promise<RisksForControlResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<RisksForControlResponse>(
    `/organizations/${orgId}/risks-for-control/${encodeURIComponent(scfId)}`
  )
}

/**
 * Get controls that address a specific risk code based on SCF catalog mappings.
 * Returns both catalog control IDs and scoped controls for this organisation.
 */
export async function getControlsForRisk(
  riskCode: string,
  orgId?: string
): Promise<ControlsForRiskResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<ControlsForRiskResponse>(
    `/organizations/${orgId}/controls-for-risk/${encodeURIComponent(riskCode)}`
  )
}

// =============================================================================
// Vendor Management API (TPRM)
// =============================================================================

/**
 * Get all vendors for an organisation
 */
export async function getVendors(
  filters?: {
    status?: VendorStatus
    criticality?: VendorCriticality
    category?: string
    search?: string
  },
  orgId?: string
): Promise<Vendor[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  const params = new URLSearchParams()
  if (filters?.status) params.append('status', filters.status)
  if (filters?.criticality) params.append('criticality', filters.criticality)
  if (filters?.category) params.append('category', filters.category)
  if (filters?.search) params.append('search', filters.search)
  const queryString = params.toString()
  return apiFetch<Vendor[]>(
    `/organizations/${orgId}/vendors${queryString ? `?${queryString}` : ''}`
  )
}

/**
 * Get a single vendor by ID
 */
export async function getVendor(
  vendorId: string,
  orgId?: string
): Promise<Vendor> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<Vendor>(`/organizations/${orgId}/vendors/${vendorId}`)
}

/**
 * Create a new vendor
 */
export async function createVendor(
  vendor: VendorInput,
  orgId?: string
): Promise<Vendor> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<Vendor>(
    `/organizations/${orgId}/vendors`,
    {
      method: 'POST',
      body: JSON.stringify(vendor),
    }
  )
}

/**
 * Partially update a vendor
 */
export async function updateVendor(
  vendorId: string,
  updates: VendorUpdateType,
  orgId?: string
): Promise<Vendor> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<Vendor>(
    `/organizations/${orgId}/vendors/${vendorId}`,
    {
      method: 'PATCH',
      body: JSON.stringify(updates),
    }
  )
}

/**
 * Delete a vendor
 */
export async function deleteVendor(
  vendorId: string,
  orgId?: string
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/vendors/${vendorId}`,
    { method: 'DELETE' }
  )
}

/**
 * Get assessments for a vendor
 */
export async function getVendorAssessments(
  vendorId: string,
  orgId?: string
): Promise<VendorAssessment[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorAssessment[]>(
    `/organizations/${orgId}/vendors/${vendorId}/assessments`
  )
}

/**
 * Trigger an AI assessment for a vendor (the single assessment pipeline).
 * Returns 202 with the new assessment id and background job id.
 */
export async function triggerVendorAIAssessment(
  vendorId: string,
  body: VendorAIAssessmentTriggerRequest,
  orgId?: string
): Promise<VendorAIAssessmentTriggerResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorAIAssessmentTriggerResponse>(
    `/organizations/${orgId}/vendors/${vendorId}/assessments`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    }
  )
}

/**
 * Get a single vendor assessment (including full report fields)
 */
export async function getVendorAssessment(
  vendorId: string,
  assessmentId: string,
  orgId?: string
): Promise<VendorAssessment> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorAssessment>(
    `/organizations/${orgId}/vendors/${vendorId}/assessments/${assessmentId}`
  )
}

/**
 * Poll the status of a vendor assessment
 */
export async function getVendorAssessmentStatus(
  vendorId: string,
  assessmentId: string,
  orgId?: string
): Promise<VendorAssessmentStatusResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorAssessmentStatusResponse>(
    `/organizations/${orgId}/vendors/${vendorId}/assessments/${assessmentId}/status`
  )
}

/**
 * Get the most recent completed AI assessment for a vendor (404 if none)
 */
export async function getLatestVendorAssessment(
  vendorId: string,
  orgId?: string
): Promise<VendorAssessment> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorAssessment>(
    `/organizations/${orgId}/vendors/${vendorId}/assessments/latest`
  )
}

/**
 * Get certifications for a vendor
 */
export async function getVendorCertifications(
  vendorId: string,
  orgId?: string
): Promise<VendorCertification[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorCertification[]>(
    `/organizations/${orgId}/vendors/${vendorId}/certifications`
  )
}

/**
 * Create a vendor certification
 */
export async function createVendorCertification(
  vendorId: string,
  certification: VendorCertificationInput,
  orgId?: string
): Promise<VendorCertification> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorCertification>(
    `/organizations/${orgId}/vendors/${vendorId}/certifications`,
    {
      method: 'POST',
      body: JSON.stringify(certification),
    }
  )
}

// ---------------------------------------------------------------------------
// Vendor Action Items & Compensating Controls
// ---------------------------------------------------------------------------

import type {
  VendorAIAssessmentTriggerRequest,
  VendorAIAssessmentTriggerResponse,
  VendorAssessmentStatusResponse,
  VendorActionItem,
  VendorActionItemInput,
  VendorCompensatingControl,
  VendorCompensatingControlInput,
} from '../types'

// ============================================================================
// Control deficiencies (PIG R8). Reading needs viewer; raising and updating
// need editor. A deficiency is never deleted: one raised in error is cancelled.
// ============================================================================

import type { Deficiency, DeficiencyCreate, DeficiencyFilters, DeficiencySummary, DeficiencyUpdate } from '../types'

export async function listDeficiencies(
  orgId: string,
  filters: DeficiencyFilters = {}
): Promise<Deficiency[]> {
  const params = new URLSearchParams()
  if (filters.status) params.append('status', filters.status)
  if (filters.open_only) params.append('open_only', 'true')
  if (filters.scf_id) params.append('scf_id', filters.scf_id)
  if (filters.domain) params.append('domain', filters.domain)
  if (filters.risk_code) params.append('risk_code', filters.risk_code)
  const query = params.toString()
  return apiFetch(`/organizations/${orgId}/deficiencies${query ? `?${query}` : ''}`)
}

export async function getDeficiencySummary(
  orgId: string
): Promise<DeficiencySummary> {
  return apiFetch(`/organizations/${orgId}/deficiencies/summary`)
}

export async function createDeficiency(
  orgId: string,
  body: DeficiencyCreate
): Promise<Deficiency> {
  return apiFetch(`/organizations/${orgId}/deficiencies`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function updateDeficiency(
  orgId: string,
  deficiencyId: string,
  body: DeficiencyUpdate
): Promise<Deficiency> {
  return apiFetch(`/organizations/${orgId}/deficiencies/${deficiencyId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

// ============================================================================
// Organisation compensating controls (PIG R9). Reading needs viewer;
// recording, updating and deleting need editor. A delete is final: only the
// audit log keeps what the record said.
// ============================================================================

import type {
  CompensatingControl,
  CompensatingControlCreate,
  CompensatingControlFilters,
  CompensatingControlUpdate,
} from '../types'

export async function listCompensatingControls(
  orgId: string,
  filters: CompensatingControlFilters = {}
): Promise<CompensatingControl[]> {
  const params = new URLSearchParams()
  if (filters.scf_id) params.append('scf_id', filters.scf_id)
  if (filters.domain) params.append('domain', filters.domain)
  if (filters.risk_code) params.append('risk_code', filters.risk_code)
  const query = params.toString()
  return apiFetch(`/organizations/${orgId}/compensating-controls${query ? `?${query}` : ''}`)
}

export async function createCompensatingControl(
  orgId: string,
  body: CompensatingControlCreate
): Promise<CompensatingControl> {
  return apiFetch(`/organizations/${orgId}/compensating-controls`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function updateCompensatingControl(
  orgId: string,
  id: string,
  body: CompensatingControlUpdate
): Promise<CompensatingControl> {
  return apiFetch(`/organizations/${orgId}/compensating-controls/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export async function deleteCompensatingControl(
  orgId: string,
  id: string
): Promise<void> {
  await apiFetch<{ success: boolean; message: string }>(
    `/organizations/${orgId}/compensating-controls/${id}`,
    { method: 'DELETE' }
  )
}

// ============================================================================
// Due care (PIG R10). Reading the validation schedule and the posture
// snapshots needs viewer; recording a validation and taking a snapshot need
// editor. Neither write can be undone: a validation replaces the control's
// last one, and a month has one snapshot that is never replaced.
// ============================================================================

import type {
  ControlValidation,
  ControlValidationFilters,
  ControlValidationList,
  PostureSnapshot,
} from '../types'

export async function listControlValidations(
  orgId: string,
  filters: ControlValidationFilters = {}
): Promise<ControlValidationList> {
  const params = new URLSearchParams()
  if (filters.state) params.append('state', filters.state)
  if (filters.domain) params.append('domain', filters.domain)
  if (filters.scf_id) params.append('scf_id', filters.scf_id)
  const query = params.toString()
  return apiFetch(`/organizations/${orgId}/control-validations${query ? `?${query}` : ''}`)
}

export async function recordControlValidation(
  orgId: string,
  scfId: string,
  note: string
): Promise<ControlValidation> {
  return apiFetch(`/organizations/${orgId}/scoped-controls/${encodeURIComponent(scfId)}/validation`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  })
}

export async function listPostureSnapshots(orgId: string, limit = 24): Promise<PostureSnapshot[]> {
  return apiFetch(`/organizations/${orgId}/posture-snapshots?limit=${limit}`)
}

export async function createPostureSnapshot(orgId: string): Promise<PostureSnapshot> {
  return apiFetch(`/organizations/${orgId}/posture-snapshots`, { method: 'POST' })
}

// ============================================================================
// Capability tests (PIG R11). Reading needs viewer; recording, correcting and
// adding a finding need editor. A test is never deleted, and each finding is
// recorded as a deficiency: one found in error is cancelled there.
// ============================================================================

import type {
  CapabilityTest,
  CapabilityTestCreate,
  CapabilityTestFilters,
  CapabilityTestFinding,
  CapabilityTestUpdate,
} from '../types'

export async function listCapabilityTests(
  orgId: string,
  filters: CapabilityTestFilters = {}
): Promise<CapabilityTest[]> {
  const params = new URLSearchParams()
  if (filters.test_type) params.append('test_type', filters.test_type)
  const query = params.toString()
  return apiFetch(`/organizations/${orgId}/capability-tests${query ? `?${query}` : ''}`)
}

export async function getCapabilityTest(orgId: string, testId: string): Promise<CapabilityTest> {
  return apiFetch(`/organizations/${orgId}/capability-tests/${testId}`)
}

export async function createCapabilityTest(
  orgId: string,
  body: CapabilityTestCreate
): Promise<CapabilityTest> {
  return apiFetch(`/organizations/${orgId}/capability-tests`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function updateCapabilityTest(
  orgId: string,
  testId: string,
  body: CapabilityTestUpdate
): Promise<CapabilityTest> {
  return apiFetch(`/organizations/${orgId}/capability-tests/${testId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export async function addCapabilityTestFinding(
  orgId: string,
  testId: string,
  body: CapabilityTestFinding
): Promise<Deficiency> {
  return apiFetch(`/organizations/${orgId}/capability-tests/${testId}/findings`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function getVendorActionItems(
  vendorId: string,
  orgId?: string
): Promise<VendorActionItem[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorActionItem[]>(
    `/organizations/${orgId}/vendors/${vendorId}/action-items`
  )
}

export async function createVendorActionItem(
  vendorId: string,
  data: VendorActionItemInput,
  orgId?: string
): Promise<VendorActionItem> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorActionItem>(
    `/organizations/${orgId}/vendors/${vendorId}/action-items`,
    { method: 'POST', body: JSON.stringify(data) }
  )
}

export async function updateVendorActionItem(
  vendorId: string,
  itemId: string,
  data: Partial<VendorActionItemInput>,
  orgId?: string
): Promise<VendorActionItem> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorActionItem>(
    `/organizations/${orgId}/vendors/${vendorId}/action-items/${itemId}`,
    { method: 'PATCH', body: JSON.stringify(data) }
  )
}

export async function deleteVendorActionItem(
  vendorId: string,
  itemId: string,
  orgId?: string
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ message: string }>(
    `/organizations/${orgId}/vendors/${vendorId}/action-items/${itemId}`,
    { method: 'DELETE' }
  )
}

export async function getOrgVendorActionItems(
  orgId?: string
): Promise<VendorActionItem[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorActionItem[]>(
    `/organizations/${orgId}/vendor-action-items`
  )
}

// ---------------------------------------------------------------------------
// Vendor Compensating Controls
// ---------------------------------------------------------------------------

export async function getVendorCompensatingControls(
  vendorId: string,
  orgId?: string
): Promise<VendorCompensatingControl[]> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorCompensatingControl[]>(
    `/organizations/${orgId}/vendors/${vendorId}/compensating-controls`
  )
}

export async function createVendorCompensatingControl(
  vendorId: string,
  data: VendorCompensatingControlInput,
  orgId?: string
): Promise<VendorCompensatingControl> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorCompensatingControl>(
    `/organizations/${orgId}/vendors/${vendorId}/compensating-controls`,
    { method: 'POST', body: JSON.stringify(data) }
  )
}

export async function updateVendorCompensatingControl(
  vendorId: string,
  controlId: string,
  data: Partial<VendorCompensatingControlInput>,
  orgId?: string
): Promise<VendorCompensatingControl> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<VendorCompensatingControl>(
    `/organizations/${orgId}/vendors/${vendorId}/compensating-controls/${controlId}`,
    { method: 'PATCH', body: JSON.stringify(data) }
  )
}

export async function deleteVendorCompensatingControl(
  vendorId: string,
  controlId: string,
  orgId?: string
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<{ message: string }>(
    `/organizations/${orgId}/vendors/${vendorId}/compensating-controls/${controlId}`,
    { method: 'DELETE' }
  )
}

// ============================================================================
// API Key Management
// ============================================================================

export interface OrgApiKey {
  id: string
  name: string
  key_prefix: string
  role: string
  is_active: boolean
  expires_at: string | null
  last_used_at: string | null
  created_at: string
  user_id: string
  user_email: string | null
}

export interface OrgApiKeyCreated extends OrgApiKey {
  plaintext_key: string
  warning: string
}

/** Ranks a key may carry. The backend caps the choice at the creator's own role. */
export type OrgApiKeyRole = 'viewer' | 'editor' | 'admin'

export async function getOrgApiKeys(orgId: string): Promise<OrgApiKey[]> {
  return apiFetch<OrgApiKey[]>(`/organizations/${orgId}/api-keys`)
}

export async function createOrgApiKey(
  orgId: string,
  name: string,
  expiresAt?: string,
  role?: OrgApiKeyRole
): Promise<OrgApiKeyCreated> {
  const body: Record<string, unknown> = { name }
  if (expiresAt && expiresAt.trim()) {
    // Convert date-only (YYYY-MM-DD) to full ISO datetime for Pydantic
    body.expires_at = expiresAt.includes('T') ? expiresAt : `${expiresAt}T23:59:59`
  }
  // Omitted means "the creator's role" on the server — keep the field out of
  // the body rather than sending null so older backends ignore nothing new.
  if (role) {
    body.role = role
  }
  return apiFetch<OrgApiKeyCreated>(`/organizations/${orgId}/api-keys`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function revokeOrgApiKey(
  orgId: string,
  keyId: string
): Promise<{ message: string }> {
  return apiFetch<{ message: string }>(`/organizations/${orgId}/api-keys/${keyId}`, {
    method: 'DELETE',
  })
}

// =============================================================================
// Dashboard Work Queue API
// =============================================================================

export interface OverdueEvidenceItem {
  task_id: string
  evidence_id: string
  title: string | null
  due_date: string
  days_overdue: number
  priority: string | null
}

export interface BlockingControlItem {
  scf_id: string
  implementation_status: string
  days_stale: number
}

export interface StaleCollectionItem {
  evidence_id: string
  next_collection_date: string
  days_overdue: number
}

export interface WorkQueueResponse {
  overdue_evidence: OverdueEvidenceItem[]
  blocking_controls: BlockingControlItem[]
  stale_collections: StaleCollectionItem[]
  total_items: number
}

export async function getWorkQueue(orgId?: string, assignedToMe?: boolean): Promise<WorkQueueResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  const suffix = assignedToMe ? '?assigned_to_me=true' : ''
  return apiFetch<WorkQueueResponse>(`/organizations/${orgId}/dashboard/work-queue${suffix}`)
}

/** Controls claimed with nothing behind them (#1497). */
export interface UnsupportedClaimsResponse {
  /** Controls on the list; one with both reasons counts once. */
  total: number
  without_evidence: number
  not_validated: number
  items: { scf_id: string; reasons: string[] }[]
}

export async function getUnsupportedClaims(orgId: string): Promise<UnsupportedClaimsResponse> {
  return apiFetch<UnsupportedClaimsResponse>(`/organizations/${orgId}/dashboard/unsupported-claims`)
}

// ── Capability Themes (KSI Posture) ──

import type { CapabilityThemeListResponse, CapabilityThemeControlsResponse, CapabilityThemeEvidencePostureResponse } from '../types'

export async function getCapabilityThemes(orgId?: string): Promise<CapabilityThemeListResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<CapabilityThemeListResponse>(`/organizations/${orgId}/capability-themes`)
}

export async function getCapabilityThemeControls(
  themeCode: string,
  params?: {
    limit?: number
    offset?: number
    /** The server lists in-scope controls only unless told otherwise. */
    scope_status?: 'in_scope' | 'out_of_scope' | 'all'
  },
  orgId?: string
): Promise<CapabilityThemeControlsResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  const searchParams = new URLSearchParams()
  if (params?.limit) searchParams.set('limit', String(params.limit))
  if (params?.offset) searchParams.set('offset', String(params.offset))
  if (params?.scope_status) searchParams.set('scope_status', params.scope_status)
  const qs = searchParams.toString()
  return apiFetch<CapabilityThemeControlsResponse>(
    `/organizations/${orgId}/capability-themes/${encodeURIComponent(themeCode)}/controls${qs ? `?${qs}` : ''}`
  )
}

export async function getCapabilityThemeEvidencePosture(orgId?: string): Promise<CapabilityThemeEvidencePostureResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<CapabilityThemeEvidencePostureResponse>(`/organizations/${orgId}/capability-themes/evidence-posture`)
}

// ── Audit Log ──

import type { AuditLogListResponse } from '../types'

export async function getAuditLog(
  scfId: string,
  orgId?: string,
  limit: number = 50,
  offset: number = 0
): Promise<AuditLogListResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  const params = new URLSearchParams({
    scf_id: scfId,
    entity_type: 'scoped_control',
    limit: String(limit),
    offset: String(offset),
  })
  return apiFetch<AuditLogListResponse>(`/organizations/${orgId}/audit-log?${params}`)
}

export async function getOrgAuditLog(
  orgId: string,
  params: {
    entity_type?: string
    entity_id?: string
    action?: string
    action_source?: string
    actor_id?: string
    date_from?: string
    date_to?: string
    search_text?: string
    limit?: number
    offset?: number
  } = {}
): Promise<AuditLogListResponse> {
  const query = new URLSearchParams()
  if (params.entity_type) query.set('entity_type', params.entity_type)
  if (params.entity_id) query.set('entity_id', params.entity_id)
  if (params.action) query.set('action', params.action)
  if (params.action_source) query.set('action_source', params.action_source)
  if (params.actor_id) query.set('changed_by_user_id', params.actor_id)
  if (params.date_from) query.set('date_from', params.date_from)
  if (params.date_to) query.set('date_to', params.date_to)
  if (params.search_text) query.set('search_text', params.search_text)
  query.set('limit', String(params.limit ?? 50))
  query.set('offset', String(params.offset ?? 0))
  return apiFetch<AuditLogListResponse>(`/organizations/${orgId}/audit-log?${query}`)
}

export async function getScopePreferences(orgId: string): Promise<{
  active_frameworks: string[]
  audit_mode_locked: boolean
  audit_label: string | null
}> {
  return apiFetch(`/organizations/${orgId}/scope-preferences`)
}

export async function upsertScopePreferences(orgId: string, active_frameworks: string[]): Promise<{
  active_frameworks: string[]
}> {
  return apiFetch(`/organizations/${orgId}/scope-preferences`, {
    method: 'PUT',
    body: JSON.stringify({ active_frameworks }),
  })
}

// ---------------------------------------------------------------------------
// Evidence Files API (Issues #325, #327)
// ---------------------------------------------------------------------------

/**
 * Preparer assertions (#786, #802) — what a *person* claims the artefact is
 * evidence of, as opposed to what the server measured about the bytes.
 *
 * Every field is nullable and stays that way. `null` means **not asserted**,
 * which is the true state of most evidence in most tenants and must render
 * differently from an asserted value — never as a blank that reads like an
 * oversight, and never defaulted from `uploaded_at`.
 */
export interface PreparerAssertions {
  /** First day the evidence actually covers. A 2023 access review uploaded today covers 2023. */
  effective_period_start: string | null
  /** Last day the evidence actually covers. Asserted with the start or not at all. */
  effective_period_end: string | null
  /** The denominator. Without it a file count is not a coverage statement. */
  population_size: number | null
  population_source: string | null
  /** The numerator. */
  sample_size: number | null
  sample_method: string | null
  sample_basis: string | null
  /** Information Produced by the Entity — the most-failed area in Big 4 testing. */
  ipe_source_system: string | null
  ipe_query_or_filter: string | null
  ipe_extracted_by_user_id: string | null
  ipe_extracted_at: string | null
  ipe_completeness_check: string | null
}

/** The same fields as a capture payload: every one optional, none defaulted. */
export type PreparerAssertionsInput = Partial<{
  [K in keyof PreparerAssertions]: PreparerAssertions[K]
}>

export interface EvidenceFileUploadUrlRequest {
  filename: string
  content_type: string
  file_size_bytes: number
}

/**
 * How to upload to the presigned target. Stated by the backend, never guessed.
 *
 * `POST` is a presigned POST: send `fields` plus the file as multipart form
 * data. `PUT` is a self-contained URL: send the file as the raw body. A value
 * outside this set means a backend newer than this client, and the upload is
 * refused rather than attempted with a guessed verb.
 */
export type EvidenceUploadMethod = 'POST' | 'PUT'

export interface EvidenceFileUploadUrlResponse {
  /** The verb to upload with. See {@link EvidenceUploadMethod}. */
  method: EvidenceUploadMethod
  /** Which storage provider signed this. Informational: the verb is `method`. */
  provider: string
  url: string
  fields: Record<string, string>
  s3_key: string
  expires_in: number
  /**
   * Opaque signed ticket binding this key to the org, evidence item and user.
   * Pass it back verbatim on confirm — the backend refuses a key that arrives
   * without a matching ticket. Null only when the deployment has no signing
   * secret configured, in which case confirm will refuse anyway.
   */
  upload_ticket: string | null
}

export interface EvidenceFileConfirmRequest extends PreparerAssertionsInput {
  s3_key: string
  sha256_hash?: string
  upload_ticket?: string | null
}

export interface EvidenceFileResponse extends PreparerAssertions {
  id: string
  organization_id: string
  evidence_id: string
  filename: string
  s3_key: string
  content_type: string
  file_size_bytes: number
  /** What the uploader claimed before upload. Never overwritten. */
  sha256_hash: string | null
  classification: string
  scan_status: string
  /** What the server measured over the stored bytes. */
  computed_sha256: string | null
  hash_verification_status: string
  hash_verified_at: string | null
  /**
   * Short label for the UI: 'infected' | 'hash_mismatch' | 'unreadable' |
   * 'not_yet_scanned', or null when there is nothing to flag.
   */
  integrity_badge: string | null
  uploaded_by_user_id: string | null
  uploaded_at: string
  expires_at: string | null
  is_deleted: boolean
  download_url: string | null
  uploaded_by: { id: string; display_name: string; email: string } | null
  review_status: string
  reviewed_by_user_id: string | null
  reviewed_at: string | null
  review_notes: string | null
  reviewed_by: { id: string; display_name: string; email: string } | null
  /**
   * Set when the platform wrote this file from a linked generated document.
   * The version is the stored generation number; label it with docVersionLabel.
   */
  source_document_id?: string | null
  source_document_version_id?: string | null
  source_document_version?: number | null
}

export interface EvidenceFileListResponse {
  files: EvidenceFileResponse[]
  total: number
  /**
   * Whether the caller may add a file to this item: an editor, or a viewer
   * whose own evidence item it is. Absent from a backend older than #1498.
   */
  can_upload?: boolean
}

/** One evidence file no person has reviewed yet (#1498). */
export interface EvidenceFileAwaitingReview {
  id: string
  evidence_id: string
  filename: string
  uploaded_at: string
  uploaded_by: import('../types').UserSimple | null
}

export interface EvidenceFilesAwaitingReviewResponse {
  files: EvidenceFileAwaitingReview[]
  total: number
}

// ---- Evidence file types (#1309) ----

/** Which viewer a stored file gets. Chosen by the server per content type. */
export type EvidenceFilePreviewMode =
  | 'pdf'
  | 'image'
  | 'markdown'
  | 'code'
  | 'csv'
  | 'structured'
  | 'none'

export interface EvidenceFileTypeInfo {
  content_type: string
  /** Shown to people. Unique per content type. */
  label: string
  /** Lower case, with the leading dot. */
  extensions: string[]
  preview: EvidenceFilePreviewMode
  ai_readable: boolean
}

/**
 * Everything the platform accepts as evidence. The one list: the upload
 * control and the viewer read it rather than carrying a copy of their own.
 */
export interface EvidenceFileTypesResponse {
  max_file_size_bytes: number
  types: EvidenceFileTypeInfo[]
}

export async function getEvidenceFileTypes(): Promise<EvidenceFileTypesResponse> {
  return apiFetch<EvidenceFileTypesResponse>('/evidence-file-types')
}

/**
 * The server's reading of a file the browser cannot show by itself (Office
 * documents, archives, email). Every string in it came out of an uploaded
 * file and is untrusted: render as text only.
 */
export interface EvidenceFileStructuredPreview {
  kind: 'document' | 'spreadsheet' | 'slides' | 'archive' | 'email'
  truncated: boolean
  note?: string | null
  paragraphs?: string[]
  sheets?: Array<{ name: string; rows: string[][]; truncated: boolean }>
  slides?: Array<{ number: number; paragraphs: string[] }>
  members?: Array<{
    name: string
    size_bytes: number
    /** Null when the platform does not read this kind of member. */
    label: string | null
    readable: boolean
    note: string | null
  }>
  headers?: {
    from?: string | null
    to?: string | null
    cc?: string | null
    subject?: string | null
    date?: string | null
  }
  body?: string
  attachments?: Array<{ name: string; content_type: string; size_bytes: number }>
}

export async function getEvidenceFilePreview(
  orgId: string,
  evidenceId: string,
  fileId: string
): Promise<EvidenceFileStructuredPreview> {
  return apiFetch<EvidenceFileStructuredPreview>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/${fileId}/preview`
  )
}

export async function reviewEvidenceFile(
  orgId: string,
  evidenceId: string,
  fileId: string,
  reviewData: { review_status: string; review_notes?: string }
): Promise<EvidenceFileResponse> {
  return apiFetch<EvidenceFileResponse>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/${fileId}/review`,
    {
      method: 'PATCH',
      body: JSON.stringify(reviewData),
    }
  )
}

export async function getEvidenceUploadUrl(
  evidenceId: string,
  request: EvidenceFileUploadUrlRequest,
  orgId?: string
): Promise<EvidenceFileUploadUrlResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<EvidenceFileUploadUrlResponse>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/upload-url`,
    {
      method: 'POST',
      body: JSON.stringify(request),
    }
  )
}

export async function confirmEvidenceUpload(
  evidenceId: string,
  request: EvidenceFileConfirmRequest,
  orgId?: string
): Promise<EvidenceFileResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<EvidenceFileResponse>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/confirm`,
    {
      method: 'POST',
      body: JSON.stringify(request),
    }
  )
}

export async function listEvidenceFiles(
  evidenceId: string,
  orgId?: string
): Promise<EvidenceFileListResponse> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  return apiFetch<EvidenceFileListResponse>(
    `/organizations/${orgId}/evidence/${evidenceId}/files`
  )
}

/** Files no person has reviewed yet, newest first. Editors and above only. */
export async function listEvidenceFilesAwaitingReview(
  orgId: string,
  params: { limit: number; offset: number },
): Promise<EvidenceFilesAwaitingReviewResponse> {
  const query = new URLSearchParams({
    limit: String(params.limit),
    offset: String(params.offset),
  })
  return apiFetch<EvidenceFilesAwaitingReviewResponse>(
    `/organizations/${orgId}/evidence-files/awaiting-review?${query}`,
  )
}

/** One evidence file's metadata, including a short-lived signed `download_url`. */
export async function getEvidenceFile(
  evidenceId: string,
  fileId: string,
  orgId: string
): Promise<EvidenceFileResponse> {
  return apiFetch<EvidenceFileResponse>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/${fileId}`
  )
}

export async function deleteEvidenceFile(
  evidenceId: string,
  fileId: string,
  orgId?: string
): Promise<void> {
  if (!orgId) {
    const org = await getCurrentOrganization()
    orgId = org.id
  }
  await apiFetch<void>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/${fileId}`,
    { method: 'DELETE' }
  )
}

// ---- Webhook endpoint management (Issue #219) ----

interface CreateWebhookEndpointRequest {
  name: string
  description?: string
  allowed_evidence_ids?: string[]
  rate_limit_per_minute?: number
}

export interface WebhookEndpointCreatedResponse {
  id: string
  organization_id: string
  name: string
  description: string | null
  secret_prefix: string
  is_active: boolean
  allowed_evidence_ids: string[] | null
  rate_limit_per_minute: number | null
  created_by_user_id: string | null
  last_delivery_at: string | null
  delivery_count: number
  created_at: string
  updated_at: string
  plaintext_secret: string
  warning: string
}

export async function createWebhookEndpoint(
  orgId: string,
  request: CreateWebhookEndpointRequest
): Promise<WebhookEndpointCreatedResponse> {
  return apiFetch<WebhookEndpointCreatedResponse>(
    `/organizations/${orgId}/webhook-endpoints`,
    { method: 'POST', body: JSON.stringify(request) }
  )
}

export interface WebhookEndpointResponse {
  id: string
  organization_id: string
  name: string
  description: string | null
  secret_prefix: string
  is_active: boolean
  allowed_evidence_ids: string[] | null
  rate_limit_per_minute: number | null
  delivery_count: number
  last_delivery_at?: string | null
  created_at: string
  updated_at: string
}

export async function listWebhookEndpoints(
  orgId: string
): Promise<WebhookEndpointResponse[]> {
  return apiFetch<WebhookEndpointResponse[]>(
    `/organizations/${orgId}/webhook-endpoints`
  )
}

export async function testWebhookEndpoint(
  orgId: string,
  endpointId: string
): Promise<void> {
  // Send a lightweight GET to verify the endpoint exists and is active
  await apiFetch<WebhookEndpointResponse>(
    `/organizations/${orgId}/webhook-endpoints/${endpointId}`
  )
}

export async function rotateWebhookSecret(
  orgId: string,
  endpointId: string
): Promise<WebhookEndpointCreatedResponse> {
  return apiFetch<WebhookEndpointCreatedResponse>(
    `/organizations/${orgId}/webhook-endpoints/${endpointId}/rotate-secret`,
    { method: 'POST' }
  )
}

export async function revokeWebhookEndpoint(
  orgId: string,
  endpointId: string
): Promise<{ message: string }> {
  return apiFetch<{ message: string }>(
    `/organizations/${orgId}/webhook-endpoints/${endpointId}`,
    { method: 'DELETE' }
  )
}

export interface WebhookDelivery {
  id: string
  webhook_endpoint_id: string
  organization_id: string
  evidence_id: string
  event_id: string | null
  content_type: string | null
  signature_valid: boolean
  status: string
  error_message: string | null
  evidence_file_id: string | null
  ip_address: string | null
  user_agent: string | null
  created_at: string
  processed_at: string | null
}

export interface WebhookDeliveryList {
  deliveries: WebhookDelivery[]
  total: number
}

export async function getWebhookDeliveries(
  orgId: string,
  endpointId: string,
  limit = 50,
  offset = 0
): Promise<WebhookDeliveryList> {
  return apiFetch<WebhookDeliveryList>(
    `/organizations/${orgId}/webhook-endpoints/${endpointId}/deliveries?limit=${limit}&offset=${offset}`
  )
}

// ---- Evidence Health Dashboard (Issue #220) ----

interface EvidenceHealthItem {
  evidence_id: string
  evidence_name: string | null
  collecting_system: string | null
  frequency: string | null
  last_file_uploaded_at: string | null
  days_since_upload: number | null
  /** Latest date this evidence claims to cover. Drives the traffic light. */
  coverage_through: string | null
  /** Days since `coverage_through`. The staleness measure, not `days_since_upload`. */
  days_since_coverage: number | null
  /** `asserted_period` when a preparer said so; `upload_date` when it is a proxy. */
  staleness_basis: 'asserted_period' | 'upload_date'
  staleness_threshold_days: number | null
  status: 'green' | 'amber' | 'red' | 'unknown'
  file_count: number
  latest_validation_status: string | null
  latest_assessment_status: string | null
  latest_assessment_score: number | null
  control_mappings: string[]
}

interface EvidenceHealthSummary {
  total_tracked: number
  green_count: number
  amber_count: number
  red_count: number
  unknown_count: number
  green_pct: number
  amber_pct: number
  red_pct: number
}

export interface EvidenceHealthResponse {
  summary: EvidenceHealthSummary
  items: EvidenceHealthItem[]
}

export async function getEvidenceHealth(
  orgId: string
): Promise<EvidenceHealthResponse> {
  return apiFetch<EvidenceHealthResponse>(
    `/organizations/${orgId}/evidence-health`
  )
}

// ---- Evidence upcoming deadlines (#482) ----

export interface UpcomingEvidenceItem {
  evidence_id: string
  evidence_name: string | null
  frequency: string | null
  collecting_system: string | null
  last_uploaded_at: string | null
  next_due: string | null
  /**
   * Days until the next collection is due. `null` means the evidence has
   * NEVER been collected, so no due date exists to count towards (#788).
   * The API used to answer -999 here and the dashboard printed it as
   * "Overdue (999d)"; a null cannot be formatted by accident.
   */
  days_until_due: number | null
  is_overdue: boolean
  file_count: number
}

export interface UpcomingEvidenceResponse {
  items: UpcomingEvidenceItem[]
  total: number
}

export async function getUpcomingEvidence(
  orgId: string,
  days: number = 14
): Promise<UpcomingEvidenceResponse> {
  return apiFetch<UpcomingEvidenceResponse>(
    `/organizations/${orgId}/evidence-health/upcoming?days=${days}`
  )
}

// ---------------------------------------------------------------------------
// Audit Engagements API (Issue #378 — Phase D Frontend)
// ---------------------------------------------------------------------------

export interface AuditEngagement {
  id: string
  organization_id: string
  name: string
  frameworks: string[]
  status: 'draft' | 'active' | 'under_review' | 'closed'
  start_date: string | null
  end_date: string | null
  created_by_user_id: string | null
  created_at: string
  updated_at: string
  scope_count: number | null
}

export interface AuditEngagementCreate {
  name: string
  frameworks: string[]
  start_date?: string | null
  end_date?: string | null
}

export type EngagementScopeStatus = 'in_scope' | 'excluded' | 'not_tracked'

export interface EngagementScopeItem {
  id: string
  scoped_control_id: string | null
  scf_id: string | null
  control_name: string | null
  scope_status: EngagementScopeStatus
  out_of_scope_justification: string | null
  source_frameworks: string[]
  added_at: string
}

export async function listEngagements(orgId: string): Promise<AuditEngagement[]> {
  return apiFetch<AuditEngagement[]>(`/organizations/${orgId}/engagements`)
}

export async function createEngagement(
  orgId: string,
  data: AuditEngagementCreate
): Promise<AuditEngagement> {
  return apiFetch<AuditEngagement>(`/organizations/${orgId}/engagements`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function getEngagementScope(
  orgId: string,
  engagementId: string
): Promise<EngagementScopeItem[]> {
  return apiFetch<EngagementScopeItem[]>(
    `/organizations/${orgId}/engagements/${engagementId}/scope`
  )
}

// --- Framework-native presentation (Increment 2) ---------------------------

export interface PresentationEvidenceItem {
  id: string | null
  /** The catalog evidence object this artifact was uploaded against. */
  evidence_id: string | null
  filename: string | null
  uploaded_at: string | null
  review_status: string | null
  in_window: boolean
}

/** A catalog evidence object mapped to a control, with its artifacts. */
export interface PresentationEvidenceObject {
  evidence_id: string
  artifact_title: string | null
  area_of_focus: string | null
  artifacts: PresentationEvidenceItem[]
  in_window_count: number
}

export interface PresentationControl {
  scf_id: string
  control_name: string | null
  scope_status: EngagementScopeStatus
  out_of_scope_justification: string | null
  source_frameworks: string[]
  scoped_control_id: string | null
  implementation_status: string | null
  maturity_level: string | null
  owner: string | null
  evidence: PresentationEvidenceItem[]
  evidence_in_window_count: number
  /** The same artifacts grouped under each mapped evidence object (objects with none included). */
  evidence_objects: PresentationEvidenceObject[]
  queries: unknown[]
}

export interface PresentationClause {
  clause_id: string
  controls: PresentationControl[]
}

export interface FrameworkPresentation {
  framework: string
  start_date: string | null
  end_date: string | null
  clauses: PresentationClause[]
}

export async function getEngagementPresentation(
  orgId: string,
  engagementId: string,
  framework: string
): Promise<FrameworkPresentation> {
  return apiFetch<FrameworkPresentation>(
    `/organizations/${orgId}/engagements/${engagementId}/presentation?framework=${encodeURIComponent(framework)}`
  )
}

export async function updateEngagement(
  orgId: string,
  engagementId: string,
  data: Partial<Pick<AuditEngagement, 'name' | 'status' | 'start_date' | 'end_date'>>
): Promise<AuditEngagement> {
  return apiFetch<AuditEngagement>(`/organizations/${orgId}/engagements/${engagementId}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function deleteEngagement(orgId: string, engagementId: string): Promise<void> {
  return apiFetch<void>(`/organizations/${orgId}/engagements/${engagementId}`, {
    method: 'DELETE',
  })
}

// --- Engagement auditor grants (Increment 3) -------------------------------

export type EngagementAuditorStatus = 'invited' | 'active' | 'revoked'

/** `external` = an outside auditor; `internal` = an org member acting as the auditor. */
export type EngagementAuditorKind = 'external' | 'internal'

export interface EngagementAuditor {
  id: string
  engagement_id: string
  user_id: string
  email: string | null
  kind: EngagementAuditorKind
  status: EngagementAuditorStatus
  invited_at: string | null
  accepted_at: string | null
  revoked_at: string | null
}

export async function listEngagementAuditors(
  orgId: string,
  engagementId: string
): Promise<EngagementAuditor[]> {
  return apiFetch<EngagementAuditor[]>(
    `/organizations/${orgId}/engagements/${engagementId}/auditors`
  )
}

export async function grantEngagementAuditor(
  orgId: string,
  engagementId: string,
  userId: string,
  kind: EngagementAuditorKind = 'external'
): Promise<EngagementAuditor> {
  return apiFetch<EngagementAuditor>(
    `/organizations/${orgId}/engagements/${engagementId}/auditors`,
    { method: 'POST', body: JSON.stringify({ user_id: userId, kind }) }
  )
}

export async function revokeEngagementAuditor(
  orgId: string,
  engagementId: string,
  auditorId: string
): Promise<void> {
  return apiFetch<void>(
    `/organizations/${orgId}/engagements/${engagementId}/auditors/${auditorId}`,
    { method: 'DELETE' }
  )
}

// --- External auditors (organisation list) --------------------------------
//
// An external auditor is invited by email from outside the organisation's
// email domain. They are never a member: being on this list grants nothing
// until an admin assigns them to an engagement.

export type OrgAuditorStatus = 'invited' | 'active' | 'disabled'

export interface OrgAuditor {
  id: string
  organization_id: string
  user_id: string
  email: string
  display_name: string | null
  firm: string | null
  status: OrgAuditorStatus
  active_engagements: number
  created_at: string | null
  accepted_at: string | null
  disabled_at: string | null
}

/**
 * How an invited external auditor signs in:
 * - `temporary_password`: the bundled identity provider created an account.
 * - `link_emailed`: a one-time sign-in link was emailed to them.
 * - `link_shown`: no email could be sent; `sign_in_link` is for the admin to pass on.
 * - `link_not_sent`: no email could be sent and the link is withheld, because the
 *   auditor also serves another organisation.
 * - `existing_account`: they already have a sign-in on this platform and use it.
 */
export type OrgAuditorSignIn = 'temporary_password' | 'link_emailed' | 'link_shown' | 'link_not_sent' | 'existing_account'

export interface OrgAuditorInviteResult extends OrgAuditor {
  /** Shown once when the bundled sign-in created the account; never stored. */
  idp_temporary_password: string | null
  sign_in?: OrgAuditorSignIn | null
  /** The one-time sign-in link, present only when no email went out. Never stored. */
  sign_in_link?: string | null
}

export interface OrgAuditorSignInLinkResult {
  emailed: boolean
  /** Present only when no email could be sent. Shown once, never stored. */
  sign_in_link: string | null
  expires_at: string
}

/** Send an external auditor a fresh one-time sign-in link. Admin only. */
export async function sendOrgAuditorSignInLink(
  orgId: string,
  auditorId: string,
): Promise<OrgAuditorSignInLinkResult> {
  return apiFetch<OrgAuditorSignInLinkResult>(
    `/organizations/${orgId}/auditors/${auditorId}/sign-in-link`,
    { method: 'POST' },
  )
}

export async function listOrgAuditors(orgId: string): Promise<OrgAuditor[]> {
  return apiFetch<OrgAuditor[]>(`/organizations/${orgId}/auditors`)
}

export async function inviteOrgAuditor(
  orgId: string,
  data: { email: string; display_name?: string; firm?: string; message?: string }
): Promise<OrgAuditorInviteResult> {
  return apiFetch<OrgAuditorInviteResult>(`/organizations/${orgId}/auditors`, {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function disableOrgAuditor(orgId: string, auditorId: string): Promise<OrgAuditor> {
  return apiFetch<OrgAuditor>(`/organizations/${orgId}/auditors/${auditorId}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'disabled' }),
  })
}

/** Assign someone on the organisation's external auditor list to an engagement. */
export async function grantEngagementToOrgAuditor(
  orgId: string,
  engagementId: string,
  auditorId: string
): Promise<EngagementAuditor> {
  return apiFetch<EngagementAuditor>(
    `/organizations/${orgId}/engagements/${engagementId}/auditors`,
    { method: 'POST', body: JSON.stringify({ auditor_id: auditorId, kind: 'external' }) }
  )
}

export async function listMyEngagements(): Promise<AuditEngagement[]> {
  return apiFetch<AuditEngagement[]>(`/my-engagements`)
}

// --- Structured auditor queries (Increment 4) ------------------------------

export type EngagementQueryStatus = 'open' | 'answered' | 'closed'

export interface QueryResponseItem {
  id: string
  user_id: string | null
  /** Display name, never an email. */
  name: string | null
  /** Null for an external auditor: they get names only. */
  email: string | null
  content: string
  created_at: string
}

export interface EngagementQuery {
  id: string
  engagement_id: string
  /** A query is about exactly one thing: a control (scf_id) or an evidence object (evidence_id). */
  scf_id: string | null
  evidence_id: string | null
  raised_by_user_id: string | null
  /** Display name, never an email. */
  raised_by_name: string | null
  /** Null for an external auditor: they get names only. */
  raised_by_email: string | null
  title: string
  body: string
  status: EngagementQueryStatus
  created_at: string
  updated_at: string | null
  closed_at: string | null
  response_count: number
  responses: QueryResponseItem[] | null
}

export async function listEngagementQueries(
  orgId: string,
  engagementId: string,
  opts?: { scfId?: string; evidenceId?: string; status?: EngagementQueryStatus }
): Promise<EngagementQuery[]> {
  const params = new URLSearchParams()
  if (opts?.scfId) params.set('scf_id', opts.scfId)
  if (opts?.evidenceId) params.set('evidence_id', opts.evidenceId)
  if (opts?.status) params.set('status', opts.status)
  const qs = params.toString()
  return apiFetch<EngagementQuery[]>(
    `/organizations/${orgId}/engagements/${engagementId}/queries${qs ? `?${qs}` : ''}`
  )
}

export async function createEngagementQuery(
  orgId: string,
  engagementId: string,
  data:
    | { scf_id: string; evidence_id?: undefined; title: string; body: string }
    | { evidence_id: string; scf_id?: undefined; title: string; body: string }
): Promise<EngagementQuery> {
  return apiFetch<EngagementQuery>(
    `/organizations/${orgId}/engagements/${engagementId}/queries`,
    { method: 'POST', body: JSON.stringify(data) }
  )
}

export async function getEngagementQuery(
  orgId: string,
  engagementId: string,
  queryId: string
): Promise<EngagementQuery> {
  return apiFetch<EngagementQuery>(
    `/organizations/${orgId}/engagements/${engagementId}/queries/${queryId}`
  )
}

export async function respondToEngagementQuery(
  orgId: string,
  engagementId: string,
  queryId: string,
  content: string
): Promise<EngagementQuery> {
  return apiFetch<EngagementQuery>(
    `/organizations/${orgId}/engagements/${engagementId}/queries/${queryId}/responses`,
    { method: 'POST', body: JSON.stringify({ content }) }
  )
}

export async function updateEngagementQueryStatus(
  orgId: string,
  engagementId: string,
  queryId: string,
  status: EngagementQueryStatus
): Promise<EngagementQuery> {
  return apiFetch<EngagementQuery>(
    `/organizations/${orgId}/engagements/${engagementId}/queries/${queryId}`,
    { method: 'PATCH', body: JSON.stringify({ status }) }
  )
}

// ---- AI Evidence Assessment ----

export interface AssessmentFinding {
  category: string
  level: string
  message: string
  control_id?: string
  suggestion?: string
  /**
   * Set only on the truncation disclosure finding; null on every other.
   *
   * The assessment row has no ``truncated`` column yet, so the backend
   * persists the fact inside the findings payload and marks the one finding
   * that carries it. Identify it with ``f.truncated`` rather than by matching
   * on the message text — the wording is the backend's to change.
   */
  truncated?: boolean | null
  /** Characters actually assessed, on the truncation disclosure finding. */
  truncated_at_chars?: number | null
}

export interface EvidenceAssessmentResponse {
  id: string
  evidence_file_id: string
  organization_id: string
  evidence_id: string
  /**
   * ``sufficient`` | ``partial`` | ``insufficient`` | ``pending`` |
   * ``processing`` | ``error`` | ``unassessable``.
   *
   * ``error`` and ``unassessable`` are different claims and must stay
   * distinguishable: ``error`` means the assessment was attempted and failed,
   * ``unassessable`` means no text could be extracted from the file in the
   * first place, so no judgement was ever formed about it.
   */
  status: string
  relevance_score: number | null
  findings: AssessmentFinding[]
  summary: string | null
  model_id: string | null
  prompt_hash: string | null
  control_context_hash: string | null
  framework_version: string | null
  input_token_count: number | null
  output_token_count: number | null
  cost_cents: number | null
  processing_time_ms: number | null
  assessment_source: string
  requested_by_user_id: string | null
  assessed_at: string | null
  created_at: string

  // ---- Provenance and honesty fields (#881) ----
  // Optional on the wire so a client can run against a backend that predates
  // them; ``normalizeAssessment`` below fills the defaults, so UI code may read
  // them unguarded.
  /** Version of the assessment prompt that produced this verdict. */
  prompt_version?: string | null
  /** True when the document was cut short before analysis. */
  truncated?: boolean
  /** Characters actually assessed when ``truncated`` is true. */
  truncated_at_chars?: number | null
  /**
   * True on a trigger response the backend served from an existing verdict
   * without re-running the model.
   *
   * There is deliberately no separate "why is this unassessable" field: the
   * extraction error is written into ``summary`` and into the first finding's
   * message, so the reason renders through the paths that already exist.
   */
  cached?: boolean

  // ---- AO-grounded verdict and human review (#881 WS2/WS3) ----
  /**
   * One entry per SCF assessment objective of the mapped controls. This is
   * what the AI actually answered; ``status`` above is derived from these
   * designations rather than quoted from the model.
   */
  ao_findings?: AOFinding[]
  gap_count?: number
  cannot_assess_count?: number
  /**
   * ``confirmed`` or ``overridden`` once a person has reviewed this verdict.
   * Null means it is still a suggestion — the distinction the whole review UI
   * exists to make visible.
   */
  review_decision?: string | null
  reviewed_by_user_id?: string | null
  reviewed_at?: string | null
  /** How many verdicts this file has received. 0 = never assessed. */
  version_number?: number
  current_version_id?: string | null
  evidence_effective_date?: string | null
  effective_date_source?: string | null
  age_exceeds_12_months?: boolean | null
  unassessable_reason?: string | null
}

/** The AI's advisory read of one assessment objective. */
export interface AOFinding {
  ao_id: string
  /** appears_satisfied | gap_identified | not_applicable | cannot_assess */
  suggested_designation: string
  rationale: string
  suggestion: string
  /** Set client-side by the backend when a reviewer re-designated this objective. */
  overridden_by_human?: boolean
  override_note?: string
  /**
   * Window assessments only: the files in the window this answer relied on.
   * Empty means the objective was answered from the window as a whole (or
   * could not be answered from any file).
   */
  evidence_file_ids?: string[]
}

/** A recorded disagreement: what the AI said, and what the human said instead. */
export interface AOOverride {
  ao_id: string
  ai_designation: string | null
  human_designation: string
  note: string
}

/** One frozen verdict from a file's assessment history. */
export interface AssessmentVersion {
  id: string
  version_number: number
  /** 1 = pre-objective backfill (file-level findings only), 2 = AO-grounded. */
  schema_version: number
  status: string
  relevance_score: number | null
  summary: string | null
  findings: AssessmentFinding[]
  ao_findings: AOFinding[]
  gap_count: number
  cannot_assess_count: number
  evidence_effective_date: string | null
  effective_date_source: string | null
  age_exceeds_12_months: boolean | null
  truncated: boolean
  unassessable_reason: string | null
  model_id: string | null
  prompt_version: string | null
  assessed_at: string | null
  created_at: string
  review_decision: string | null
  review_reason: string | null
  reviewed_by_user_id: string | null
  reviewed_at: string | null
  ao_overrides: AOOverride[] | null
}

export interface AssessmentReviewQueueItem {
  /** Which layer this entry belongs to. Absent on older backends = 'file'. */
  kind?: 'file' | 'window'
  /** Set for kind='file'. */
  file_id: string | null
  evidence_id: string
  filename: string | null
  uploaded_at: string | null
  uploaded_by_user_id: string | null
  /** Set for kind='window'. */
  window_assessment_id?: string | null
  window_start?: string | null
  window_end?: string | null
  frequency_used?: string | null
  file_count?: number | null
  status: string
  relevance_score: number | null
  gap_count: number
  cannot_assess_count: number
  version_number: number
  assessed_at: string | null
  review_decision: string | null
  reviewed_at: string | null
}

export interface AssessmentReviewQueueResponse {
  items: AssessmentReviewQueueItem[]
  total: number
  limit: number
  offset: number
}

/** One objective a reviewer is answering differently from the AI. */
export interface AOOverrideRequestItem {
  ao_id: string
  human_designation: string
  note?: string
}

export interface AssessmentReviewRequest {
  decision: 'confirmed' | 'overridden'
  reason?: string
  ao_overrides?: AOOverrideRequestItem[]
}

/**
 * The single seam between the assessment wire format and the UI (#881).
 *
 * Every assessment the client hands out passes through here, so if a field is
 * renamed server-side it is remapped in one place rather than at each of the
 * half-dozen render sites. The defaults are deliberate: an absent ``truncated``
 * must read as "not truncated" rather than leak ``undefined`` into a
 * disclosure an auditor is relying on, and an absent ``cache_hit`` must read as
 * "we really did re-run it".
 */
/**
 * Read a backend timestamp as the UTC instant it actually is.
 *
 * ``assessed_at`` and friends are stored as ``DateTime(timezone=False)`` and
 * serialize with no zone designator ("2026-09-01T12:00:00"). Handed to
 * ``new Date()`` that is interpreted as *local* time, so every displayed
 * assessment time would be wrong by the viewer's UTC offset — an hour out in
 * British Summer Time, eight in California, and silently so.
 *
 * Idempotent by design: a value that already carries ``Z`` or a numeric offset
 * is returned untouched, so this keeps working if the backend ever starts
 * emitting zone-aware timestamps.
 */
export function asUtcIso(value: string | null): string | null {
  if (!value) return null
  return /(Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`
}

function normalizeAssessment(raw: EvidenceAssessmentResponse): EvidenceAssessmentResponse {
  return {
    ...raw,
    // Normalised here so every consumer gets a correct instant without each
    // one having to remember the naive-datetime quirk.
    assessed_at: asUtcIso(raw.assessed_at),
    prompt_version: raw.prompt_version ?? null,
    truncated: raw.truncated ?? false,
    truncated_at_chars: raw.truncated_at_chars ?? null,
    cached: raw.cached ?? false,
    // An absent review decision must read as "nobody has confirmed this",
    // never as undefined: every "AI suggests" / "Confirmed" decision in the UI
    // turns on this field, and undefined would make an unreviewed verdict
    // render as though it had been reviewed by nobody in particular.
    ao_findings: raw.ao_findings ?? [],
    gap_count: raw.gap_count ?? 0,
    cannot_assess_count: raw.cannot_assess_count ?? 0,
    review_decision: raw.review_decision ?? null,
    reviewed_by_user_id: raw.reviewed_by_user_id ?? null,
    reviewed_at: asUtcIso(raw.reviewed_at ?? null),
    version_number: raw.version_number ?? 0,
  }
}

export interface EvidenceAssessmentSummary {
  total_assessed: number
  sufficient_count: number
  partial_count: number
  insufficient_count: number
  /** Files nothing could be read out of. Without it the buckets do not sum. */
  unassessable_count: number
  pending_count: number
  error_count: number
  unassessed_count: number
  /** Terminal verdicts still awaiting a human decision — the queue's size. */
  awaiting_review_count: number
  average_relevance_score: number | null
  total_cost_cents: number | null
}

/**
 * Request an assessment for one evidence file.
 *
 * ``force`` re-runs the model even when an assessment for this exact
 * file/prompt/control context is already cached. A user pressing "Re-assess"
 * is asking for a fresh verdict, so that path sends it; a first-time "Assess
 * with AI" does not, and is happy to be served the cache.
 */
export async function triggerAssessment(
  orgId: string,
  evidenceId: string,
  fileId: string,
  source: string = 'on_demand',
  force: boolean = false,
): Promise<EvidenceAssessmentResponse> {
  const result = await apiFetch<EvidenceAssessmentResponse>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/${fileId}/assess`,
    { method: 'POST', body: JSON.stringify({ assessment_source: source, force }) },
  )
  return normalizeAssessment(result)
}

/**
 * Fetch the stored assessment for one evidence file, or ``null`` when there
 * genuinely isn't one yet.
 *
 * Only a 404 becomes ``null``. Every other failure — 403, 500, a dropped
 * connection — is re-thrown, because "no assessment exists" and "we could not
 * find out" are different answers and the UI has to be able to say which one it
 * is holding.
 */
export async function getAssessment(
  orgId: string,
  evidenceId: string,
  fileId: string,
): Promise<EvidenceAssessmentResponse | null> {
  try {
    const result = await apiFetch<EvidenceAssessmentResponse>(
      `/organizations/${orgId}/evidence/${evidenceId}/files/${fileId}/assessment`,
    )
    return normalizeAssessment(result)
  } catch (err: unknown) {
    if ((err as { status?: number } | null)?.status === 404) return null
    throw err
  }
}

/**
 * Record a human decision on the current AI verdict for one file (#881 WS3).
 *
 * This is not the same call as ``reviewEvidenceFile``. That one answers "do we
 * accept this document as evidence"; this one answers "was the machine right
 * about it". A file can be approved while its assessment is still an
 * unreviewed suggestion, and the two verbs are labelled differently in the UI
 * for exactly that reason.
 */
export async function reviewAssessment(
  orgId: string,
  evidenceId: string,
  fileId: string,
  body: AssessmentReviewRequest,
): Promise<EvidenceAssessmentResponse> {
  const result = await apiFetch<EvidenceAssessmentResponse>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/${fileId}/assessment/review`,
    { method: 'POST', body: JSON.stringify(body) },
  )
  return normalizeAssessment(result)
}

/** Every verdict this file has received, newest first. */
export async function listAssessmentVersions(
  orgId: string,
  evidenceId: string,
  fileId: string,
): Promise<AssessmentVersion[]> {
  return apiFetch<AssessmentVersion[]>(
    `/organizations/${orgId}/evidence/${evidenceId}/files/${fileId}/assessment/versions`,
  )
}

/**
 * AI verdicts waiting for a human decision, worst first.
 *
 * ``tier`` picks the layer: 'file' (the default, and what older backends
 * serve) lists per-file verdicts; 'window' lists window verdicts, each entry
 * carrying ``window_assessment_id`` instead of ``file_id``.
 */
export async function getAssessmentReviewQueue(
  orgId: string,
  params: { status?: string; tier?: 'file' | 'window'; limit?: number; offset?: number } = {},
): Promise<AssessmentReviewQueueResponse> {
  const query = new URLSearchParams()
  query.set('status', params.status ?? 'awaiting')
  if (params.tier !== undefined) query.set('tier', params.tier)
  if (params.limit !== undefined) query.set('limit', String(params.limit))
  if (params.offset !== undefined) query.set('offset', String(params.offset))
  return apiFetch<AssessmentReviewQueueResponse>(
    `/organizations/${orgId}/evidence/assessment/review-queue?${query.toString()}`,
  )
}

export async function bulkAssess(
  orgId: string,
  body: { evidence_id?: string; file_ids?: string[]; assess_unassessed?: boolean },
): Promise<{ queued: number; message: string }> {
  return apiFetch<{ queued: number; message: string }>(
    `/organizations/${orgId}/evidence/assess-bulk`,
    { method: 'POST', body: JSON.stringify(body) },
  )
}

export async function getAssessmentSummary(
  orgId: string,
): Promise<EvidenceAssessmentSummary> {
  return apiFetch<EvidenceAssessmentSummary>(
    `/organizations/${orgId}/evidence/assessment/summary`,
  )
}

// ---------------------------------------------------------------------------
// M4 (#574) — Per-window review + Frequency Health
// ---------------------------------------------------------------------------

import type {
  EvidenceWindowAssessment,
  EvidenceWindowAssessmentSummary,
  FrequencyHealthResponse,
  RefreshStaleWindowAssessmentsResponse,
} from '../types'

/**
 * List recent windowed assessments for an evidence_id (newest first).
 *
 * Used by the per-window review panel to surface the latest EWA. The panel
 * only renders the head row; older rows are exposed in audit/history views
 * we do not yet have a dedicated screen for.
 *
 * Backend route: ``GET /organizations/{org_id}/evidence/{evidence_id}/window-assessments``
 */
export async function listWindowAssessments(
  orgId: string,
  evidenceId: string,
  options: { limit?: number; offset?: number } = {},
): Promise<EvidenceWindowAssessment[]> {
  const params = new URLSearchParams()
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  if (options.offset !== undefined) params.set('offset', String(options.offset))
  const qs = params.toString()
  return apiFetch<EvidenceWindowAssessment[]>(
    `/organizations/${orgId}/evidence/${evidenceId}/window-assessments${qs ? `?${qs}` : ''}`,
  )
}

/**
 * Aggregate windowed-assessment metrics for the dashboard overview card.
 *
 * Backend route: ``GET /organizations/{org_id}/evidence/window-assessments/summary``
 *
 * Backend includes ``total_cost_cents`` in its response shape; we omit it
 * from this typed client because internal AI inference spend must not surface
 * in customer-facing UI.
 */
export async function getWindowAssessmentSummary(
  orgId: string,
): Promise<EvidenceWindowAssessmentSummary> {
  return apiFetch<EvidenceWindowAssessmentSummary>(
    `/organizations/${orgId}/evidence/window-assessments/summary`,
  )
}

/**
 * Reassess every evidence ID with new files since the last window
 * assessment (or never assessed). Equivalent to the nightly beat task fired
 * on demand. Capped at ``WINDOW_ASSESSMENT_NIGHTLY_CAP`` server-side.
 *
 * Backend route: ``POST /organizations/{org_id}/evidence/window-assessments/refresh-stale``
 */
export async function refreshStaleWindowAssessments(
  orgId: string,
): Promise<RefreshStaleWindowAssessmentsResponse> {
  return apiFetch<RefreshStaleWindowAssessmentsResponse>(
    `/organizations/${orgId}/evidence/window-assessments/refresh-stale`,
    { method: 'POST' },
  )
}

/**
 * Set the review state of a windowed evidence assessment (M4 PR 2 endpoint).
 *
 * ``review_status`` must be one of: ``approved``, ``rejected``,
 * ``needs_revision``, ``not_reviewed`` (revoke). Backend returns 422 on any
 * other value. ``review_notes`` is optional and capped at 2000 chars.
 *
 * Backend route: ``PUT /organizations/{org_id}/window-assessments/{ewa_id}/review``
 */
export async function reviewWindowAssessment(
  orgId: string,
  ewaId: string,
  body: { review_status: string; review_notes?: string },
): Promise<EvidenceWindowAssessment> {
  return apiFetch<EvidenceWindowAssessment>(
    `/organizations/${orgId}/window-assessments/${ewaId}/review`,
    {
      method: 'PUT',
      body: JSON.stringify(body),
    },
  )
}

/** One frozen verdict from a window's assessment history (window parity). */
export interface WindowAssessmentVersion {
  id: string
  window_assessment_id: string
  version_number: number
  /** 1 = pre-objective verdict, 2 = objective-grounded. */
  schema_version: number
  window_start: string
  window_end: string
  frequency_used: string | null
  file_ids: string[]
  file_membership: Record<string, unknown>
  status: string
  relevance_score: number | null
  summary: string | null
  findings: Array<Record<string, unknown>>
  ao_findings: AOFinding[]
  gap_count: number
  cannot_assess_count: number
  file_effective_dates: Array<Record<string, unknown>>
  unassessable_reason: string | null
  model_id: string | null
  prompt_version: string | null
  assessment_source: string | null
  assessed_at: string | null
  created_at: string
  review_decision: string | null
  review_reason: string | null
  reviewed_by_user_id: string | null
  reviewed_at: string | null
  ao_overrides: AOOverride[] | null
}

/**
 * Record a human decision on the current AI verdict for a window.
 *
 * Not the same call as ``reviewWindowAssessment``. That one says what the
 * organisation decided to do with the evidence (approve / reject / revise);
 * this one says whether a person stands behind the machine's reading of it,
 * objective by objective. Same request shape as the per-file
 * ``reviewAssessment``.
 *
 * Backend route: ``POST /organizations/{org_id}/evidence/window-assessments/{ewa_id}/verdict/review``
 */
export async function reviewWindowVerdict(
  orgId: string,
  ewaId: string,
  body: AssessmentReviewRequest,
): Promise<EvidenceWindowAssessment> {
  return apiFetch<EvidenceWindowAssessment>(
    `/organizations/${orgId}/evidence/window-assessments/${ewaId}/verdict/review`,
    { method: 'POST', body: JSON.stringify(body) },
  )
}

/** Every verdict this window has received, newest first. */
export async function listWindowAssessmentVersions(
  orgId: string,
  ewaId: string,
): Promise<WindowAssessmentVersion[]> {
  return apiFetch<WindowAssessmentVersion[]>(
    `/organizations/${orgId}/evidence/window-assessments/${ewaId}/versions`,
  )
}

/**
 * Fetch the frequency-health report for an organization (M4 PR 2 endpoint).
 *
 * Backend route: ``GET /organizations/{org_id}/evidence/frequency-health``
 *
 * ``items`` only contains misaligned rows per ISC-19; low-confidence
 * non-misaligned entries are summed in ``low_confidence_count`` for awareness.
 * The backend serves an ETag — the existing ``apiFetch`` wrapper passes it
 * through transparently.
 */
export async function getFrequencyHealth(
  orgId: string,
): Promise<FrequencyHealthResponse> {
  return apiFetch<FrequencyHealthResponse>(
    `/organizations/${orgId}/evidence/frequency-health`,
  )
}

// ─── OSS catalogue onboarding ("bring your own SCF Excel") ──────────────────

export interface CatalogStatus {
  seeded: boolean
  controls: number
}

export interface CatalogImportAccepted {
  task_id: string
  status: string
}

export interface CatalogImportStatus {
  task_id: string
  state: string
  step: string | null
  result: { catalog_meta?: Record<string, unknown> } | null
  error: string | null
}

/** Is the SCF catalogue seeded yet? Drives the onboarding gate. Unauthenticated. */
export async function getCatalogStatus(): Promise<CatalogStatus> {
  return apiFetch<CatalogStatus>('/catalog/status')
}

/**
 * Upload an SCF .xlsx to seed the catalogue (self-hosted single-tenant only).
 * Uses a raw fetch — apiFetch forces JSON content-type, which would break the
 * multipart boundary the browser must set for a file upload.
 */
export async function uploadCatalogExcel(file: File): Promise<CatalogImportAccepted> {
  const form = new FormData()
  form.append('file', file)

  const response = await fetchWithOidcRetry((bearer) =>
    fetch(`${API_BASE_URL}/admin/catalog/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}` },
      body: form,
    })
  )
  if (!response.ok) {
    let message = `Upload failed: ${response.status} ${response.statusText}`
    try {
      const body = await response.json()
      if (typeof body.detail === 'string') message = body.detail
    } catch {
      // non-JSON error body — keep status text
    }
    throw new Error(message)
  }
  return response.json()
}

/** Poll a catalogue import task. */
export async function getCatalogImportStatus(taskId: string): Promise<CatalogImportStatus> {
  return apiFetch<CatalogImportStatus>(`/admin/catalog/import/${taskId}`)
}

// ---------------------------------------------------------------------------
// Control Library canvas
// ---------------------------------------------------------------------------

/** One control's organisation-side record. Catalogue fields are joined in the browser on scf_id. */
export interface LibraryCanvasControlRow {
  scf_id: string
  scoped_control_id?: string
  selected: boolean
  implementation_status?: string
  maturity_level?: string
  priority?: string
  obligation_basis?: ObligationBasis
  material: boolean
  accountable_team_id?: string
  /** Every team assigned to the control, accountable or supporting. */
  team_ids: string[]
}

/** One evidence tracking record. The evidence request's text is in the catalogue. */
export interface LibraryCanvasEvidenceRow {
  evidence_id: string
  tracking_id: string
  is_tracked: boolean
  frequency?: string
  /** The linked system's name, else the free-text collecting system. */
  system_name?: string
  method_of_collection?: string
  next_collection_date?: string
  last_collection_date?: string
  accountable_team_id?: string
  team_ids: string[]
}

export interface LibraryCanvasData {
  controls: LibraryCanvasControlRow[]
  evidence: LibraryCanvasEvidenceRow[]
  /** Every team of the organisation; `is_active` is false for an archived one. */
  teams: { id: string; name: string; is_active?: boolean }[]
  /** The teams the signed-in person belongs to. */
  my_team_ids: string[]
}

/** The organisation's side of the Control Library canvas, in one read. */
export async function getLibraryCanvas(orgId: string): Promise<LibraryCanvasData> {
  return apiFetch<LibraryCanvasData>(`/organizations/${orgId}/library-canvas`)
}

/** The filters a canvas view can hold. The server refuses any other key. */
export type LibraryViewFilterKey =
  | 'owner' | 'pptdf' | 'csf' | 'scrm' | 'impl' | 'system' | 'fresh'
  | 'domain' | 'framework' | 'basis' | 'scope'

/** The settings of one canvas view, as the canvas reads them and the server stores them. */
export interface LibraryViewConfig {
  rows: 'controls' | 'evidence'
  mode: 'in-scope' | 'full-library'
  filters: Partial<Record<LibraryViewFilterKey, string[]>>
  weight_min: number
  material_only: boolean
  search: string
  group_by: string | null
  columns: string[]
  sort: { key: string; dir: 'asc' | 'desc' } | null
}

export interface LibrarySavedView {
  id: string
  name: string
  is_shared: boolean
  /** Whether the signed-in person saved it. Only they, or an admin for a shared view, may change it. */
  is_mine: boolean
  owner_name?: string | null
  config: LibraryViewConfig
  updated_at: string
}

export async function listLibraryViews(orgId: string): Promise<LibrarySavedView[]> {
  return apiFetch<LibrarySavedView[]>(`/organizations/${orgId}/library-views`)
}

export async function createLibraryView(
  orgId: string,
  body: { name: string; is_shared: boolean; config: LibraryViewConfig },
): Promise<LibrarySavedView> {
  return apiClient.post<LibrarySavedView>(`/organizations/${orgId}/library-views`, body)
}

export async function updateLibraryView(
  orgId: string,
  viewId: string,
  body: Partial<{ name: string; is_shared: boolean; config: LibraryViewConfig }>,
): Promise<LibrarySavedView> {
  return apiClient.patch<LibrarySavedView>(`/organizations/${orgId}/library-views/${encodeURIComponent(viewId)}`, body)
}

export async function deleteLibraryView(orgId: string, viewId: string): Promise<void> {
  await apiClient.delete(`/organizations/${orgId}/library-views/${encodeURIComponent(viewId)}`)
}

// ---- Teams and business functions (Issue #822, phase 1) ----
//
// Teams are descriptive only. Nothing below grants, checks or implies a
// permission: authorisation stays with ``organization_members.role``, and the
// backend enforces it on every one of these endpoints.

import type {
  OrgFunction,
  Team,
  TeamCreate,
  TeamDetail,
  TeamMember,
  TeamMembershipRole,
  TeamUpdate,
} from '../types'

/** The platform's static business functions, in ``display_order``. */
export async function listFunctions(): Promise<OrgFunction[]> {
  return apiClient.get<OrgFunction[]>('/functions')
}

/**
 * Teams in an organisation. Archived teams are excluded unless
 * ``includeInactive`` asks for them.
 */
export async function listTeams(
  orgId: string,
  options: {
    functionId?: string
    includeInactive?: boolean
    /**
     * Only teams the caller belongs to (#1052). Each returned row then also
     * carries ``membership_role``; on the unfiltered list that field is null.
     *
     * This is what makes the work-scope intersect honest: while the scope is
     * "My teams", a team picker fed by this option cannot offer a team the
     * caller is not on, so the AND of ``my_teams`` and ``team_id`` can never
     * be silently emptied by a choice the UI itself invited.
     */
    mine?: boolean
  } = {}
): Promise<Team[]> {
  const params = new URLSearchParams()
  if (options.functionId) params.set('function_id', options.functionId)
  if (options.includeInactive) params.set('include_inactive', 'true')
  if (options.mine) params.set('mine', 'true')
  const query = params.toString()
  return apiClient.get<Team[]>(
    `/organizations/${orgId}/teams${query ? `?${query}` : ''}`
  )
}

/** One team with its membership and advisory health signals. */
export async function getTeam(orgId: string, teamId: string): Promise<TeamDetail> {
  return apiClient.get<TeamDetail>(`/organizations/${orgId}/teams/${teamId}`)
}

export async function createTeam(orgId: string, team: TeamCreate): Promise<Team> {
  return apiClient.post<Team>(`/organizations/${orgId}/teams`, team)
}

export async function updateTeam(
  orgId: string,
  teamId: string,
  update: TeamUpdate
): Promise<Team> {
  return apiClient.patch<Team>(`/organizations/${orgId}/teams/${teamId}`, update)
}

/**
 * Archive a team. The endpoint is a DELETE but the row survives with
 * ``is_active = false`` — no membership or history is destroyed, and the team
 * comes back with ``updateTeam(..., { is_active: true })``.
 */
export async function archiveTeam(orgId: string, teamId: string): Promise<void> {
  await apiClient.delete<void>(`/organizations/${orgId}/teams/${teamId}`)
}

export async function listTeamMembers(
  orgId: string,
  teamId: string
): Promise<TeamMember[]> {
  return apiClient.get<TeamMember[]>(`/organizations/${orgId}/teams/${teamId}/members`)
}

export async function addTeamMember(
  orgId: string,
  teamId: string,
  userId: string,
  membershipRole: TeamMembershipRole
): Promise<TeamMember> {
  return apiClient.post<TeamMember>(
    `/organizations/${orgId}/teams/${teamId}/members`,
    { user_id: userId, membership_role: membershipRole }
  )
}

/**
 * Change a member's role on a team.
 *
 * ``primary`` and ``delegate`` hold one person each. Moving somebody into an
 * occupied slot demotes the incumbent to ``member`` inside this single
 * request — do not follow it with a second call to demote them by hand.
 */
export async function updateTeamMemberRole(
  orgId: string,
  teamId: string,
  userId: string,
  membershipRole: TeamMembershipRole
): Promise<TeamMember> {
  return apiClient.patch<TeamMember>(
    `/organizations/${orgId}/teams/${teamId}/members/${userId}`,
    { membership_role: membershipRole }
  )
}

export async function removeTeamMember(
  orgId: string,
  teamId: string,
  userId: string
): Promise<void> {
  await apiClient.delete<void>(
    `/organizations/${orgId}/teams/${teamId}/members/${userId}`
  )
}

// ---- Team ownership of controls and evidence (Issue #822, phase 3) ----
//
// Every URL for this feature is built here and nowhere else, against the three
// verbs the API actually exposes:
//
//   GET    /organizations/{org}/team-assignments?type=&item_ids=&team_id=
//   POST   /organizations/{org}/team-assignments   {type, item_id, team_id, is_accountable}
//   DELETE /organizations/{org}/team-assignments/{assignment_id}
//
// There is no PATCH, and none is needed: the POST is an upsert. Re-posting a
// team already assigned to an item updates its accountability and returns 200
// rather than 409, so "promote this team to accountable" is one call whether
// or not the team was already assigned — no fetch-then-branch, and no
// DELETE-then-POST, which is the two-call race the endpoint exists to remove.
//
// As with phase 1, nothing below grants or checks a permission. The writes are
// admin-only at the API; the UI hides them from non-admins as a courtesy, and
// the API refuses them as the actual boundary.

import type {
  TeamAssignableType,
  TeamAssignment,
  TeamAssignmentBatchResult,
  TeamAssignmentCreate,
  TeamAssignmentMap,
} from '../types'

/** Which item a team is being made accountable for. */
export interface TeamAssignmentTarget {
  type: TeamAssignableType
  /** Scoped control id or evidence tracking id — a database id, not an SCF id. */
  itemId: string
  teamId: string
}

/**
 * Pull the map out of the batch envelope.
 *
 * The documented body is ``{type, total, accountable_only, assignments}``.
 * Read defensively anyway: an unrecognised body degrades to "no assignments"
 * rather than throwing, because an ownership column is an enhancement to
 * somebody else's list and must not be able to take that list down with it.
 */
function unwrapAssignmentMap(body: unknown): TeamAssignmentMap {
  if (!body || typeof body !== 'object') return {}
  const record = body as Record<string, unknown>
  const inner = record.assignments
  const source = inner && typeof inner === 'object' ? (inner as Record<string, unknown>) : record
  const map: TeamAssignmentMap = {}
  for (const [itemId, value] of Object.entries(source)) {
    if (Array.isArray(value)) map[itemId] = value as TeamAssignment[]
  }
  return map
}

/**
 * Every team assignment in the organisation for one item type, indexed by item.
 *
 * ONE request per page. The controls and evidence lists render hundreds of
 * rows and a per-row fetch is an N+1 measured in seconds, so this endpoint
 * exists precisely so that no list view ever asks about a single item — see
 * ``useTeamAssignments``, which is the only caller a list should use.
 *
 * ``itemIds`` and ``teamId`` narrow the read; neither is required, and a page
 * load calls this once with nothing but the type.
 */
export async function listTeamAssignments(
  orgId: string,
  type: TeamAssignableType,
  options: { itemIds?: string[]; teamId?: string; accountableOnly?: boolean } = {}
): Promise<TeamAssignmentMap> {
  const params = new URLSearchParams({ type })
  // Repeated rather than comma-joined: the API declares item_ids as a list
  // query parameter, so one key per id is the encoding it parses.
  for (const itemId of options.itemIds ?? []) params.append('item_ids', itemId)
  if (options.teamId) params.set('team_id', options.teamId)
  if (options.accountableOnly) params.set('accountable_only', 'true')
  const body = await apiClient.get<unknown>(
    `/organizations/${orgId}/team-assignments?${params.toString()}`
  )
  return unwrapAssignmentMap(body)
}

/** The teams owning one control or evidence item. For detail panels only. */
export async function getItemTeamAssignments(
  orgId: string,
  type: TeamAssignableType,
  itemId: string
): Promise<TeamAssignment[]> {
  const map = await listTeamAssignments(orgId, type, { itemIds: [itemId] })
  return map[itemId] ?? []
}

/**
 * Assign a team to an item, or update the assignment it already has.
 *
 * The one write. 201 for a new assignment, 200 for an update; both return the
 * assignment, so callers need not care which happened.
 */
export async function assignTeamToItem(
  orgId: string,
  assignment: TeamAssignmentCreate
): Promise<TeamAssignment> {
  return apiClient.post<TeamAssignment>(
    `/organizations/${orgId}/team-assignments`,
    assignment
  )
}

/**
 * Make one owning team the accountable one.
 *
 * ONE request, whether or not the team was already assigned. A partial unique
 * index allows at most one accountable team per item, and the backend demotes
 * the incumbent inside this same transaction, having locked the item first so
 * two simultaneous claims resolve in order. A client that stood the old team
 * down first would leave the item with nobody accountable if the second call
 * failed, and would race any other admin doing the same — do not add a second
 * call here.
 */
export async function setAccountableTeam(
  orgId: string,
  target: TeamAssignmentTarget
): Promise<TeamAssignment> {
  return assignTeamToItem(orgId, {
    type: target.type,
    item_id: target.itemId,
    team_id: target.teamId,
    is_accountable: true,
  })
}

/** Stand a team down from accountable, leaving it an owner. The same upsert. */
export async function clearAccountableTeam(
  orgId: string,
  target: TeamAssignmentTarget
): Promise<TeamAssignment> {
  return assignTeamToItem(orgId, {
    type: target.type,
    item_id: target.itemId,
    team_id: target.teamId,
    is_accountable: false,
  })
}

/**
 * Assign ONE team to MANY items in a single transaction (#822 phase 4).
 *
 * The bulk bars call this instead of looping the single POST: the batch is
 * atomic (no half-assigned selection), each item's incumbent accountable team
 * is demoted inside the same transaction, and recipients get ONE aggregate
 * notification instead of one per item. Admin-only, like every assignment
 * write.
 */
export async function batchAssignTeamToItems(
  orgId: string,
  batch: {
    type: TeamAssignableType
    team_id: string
    item_ids: string[]
    is_accountable?: boolean
  }
): Promise<TeamAssignmentBatchResult> {
  return apiClient.post<TeamAssignmentBatchResult>(
    `/organizations/${orgId}/team-assignments/batch`,
    batch
  )
}

/** Remove a team's ownership entirely. The team itself is untouched. */
export async function removeTeamAssignment(
  orgId: string,
  assignmentId: string
): Promise<void> {
  await apiClient.delete<void>(`/organizations/${orgId}/team-assignments/${assignmentId}`)
}

/**
 * Organisation members with their roles, which ``getOrgMembers`` throws away.
 *
 * Used to answer one question: is the person looking at this screen an admin,
 * and so should the assignment controls be rendered at all? That is a display
 * decision only. The API is the security boundary and refuses a non-admin's
 * write regardless of what this returns.
 *
 * Carries ``member_type`` since #822 phase 2 because it costs nothing to keep
 * and this used to be the second place a membership was fetched and stripped.
 * It is carried, not consulted: ``role`` decides whether a control renders and
 * ``member_type`` must never join it in that decision — a contractor who is an
 * admin is an admin.
 */
export async function getOrgMemberships(
  orgId: string
): Promise<Array<{ user_id: string; role: string; member_type: import('../types').MemberType }>> {
  const members = await getOrgMemberSummaries(orgId)
  return members.map(m => ({
    user_id: m.user_id,
    role: m.role,
    member_type: m.member_type,
  }))
}

// ---------------------------------------------------------------------------
// Organisational journey
// ---------------------------------------------------------------------------

export interface JourneyPreconditionCheck {
  type: string
  label: string
  /** `null` means this deployment could not evaluate the check — never a pass. */
  met: boolean | null
  detail: string
}

export interface JourneyPreconditions {
  checks: JourneyPreconditionCheck[]
  met_count: number
  total_count: number
  unknown_count: number
  all_met: boolean
}

export type JourneyStageState =
  | 'locked'
  | 'active'
  | 'awaiting_attestation'
  | 'passed'
  | 'passed_conditional'

export interface JourneyStage {
  /** `null` on an unprovisioned preview — there is no row to attest against yet. */
  id: string | null
  ordinal: number
  key: string
  title: string
  summary: string | null
  expect_next: string | null
  state: JourneyStageState
  started_at: string | null
  attested_at: string | null
  attested_by_user_id: string | null
  attested_by_name: string | null
  attestation_note: string | null
  target_date: string | null
  preconditions: JourneyPreconditions
}

export interface JourneyResponse {
  /** False when the org has no journey row and this is the default template rendered as a map. */
  provisioned: boolean
  activated: boolean
  activated_at?: string | null
  practitioner: { company_name: string | null; consultant_profile_id?: string } | null
  name: string | null
  description: string | null
  template_key: string | null
  template_version: string | null
  attribution?: string | null
  current_stage_key: string | null
  stages: JourneyStage[]
  focus: JourneyPreconditionCheck[]
}

export async function getJourney(orgId: string): Promise<JourneyResponse> {
  return apiFetch<JourneyResponse>(`/organizations/${orgId}/journey`)
}

/** A stage of a practitioner-authored journey artefact, as the API's `StageSpec` accepts it. */
export interface JourneyTemplateStage {
  key: string
  title: string
  summary?: string | null
  expect_next?: string | null
  precondition_spec?: Array<Record<string, unknown>>
}

/** A practitioner-authored journey artefact. When present it wins over `template_key`. */
export interface JourneyTemplateUpload {
  template_key?: string
  template_version?: string
  name?: string
  description?: string
  stages: JourneyTemplateStage[]
}

export interface JourneyImportBody {
  template_key?: string
  activate?: boolean
  practitioner_name?: string
  template?: JourneyTemplateUpload
  /** Allow the revision to drop attested stages; their attestations are discarded and audited. */
  replace_attested?: boolean
}

export async function importJourney(
  orgId: string,
  body: JourneyImportBody
): Promise<{ id: string; template_key: string; template_version?: string | null; activated: boolean }> {
  return apiFetch(`/organizations/${orgId}/journey/import`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function attestJourneyStage(
  orgId: string,
  stageId: string,
  body: { note?: string; conditional?: boolean; target_date?: string }
): Promise<{ id: string; state: JourneyStageState; attested_at: string; next_stage_key: string | null }> {
  return apiFetch(`/organizations/${orgId}/journey/stages/${stageId}/attest`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

// ---------------------------------------------------------------------------
// Register files: export a register to a spreadsheet, import one with a preview
// ---------------------------------------------------------------------------

export type RegisterKey = 'risks' | 'vendors' | 'control-owners'

export interface RegisterImportTotals {
  rows: number
  new: number
  changed: number
  unchanged: number
  refused: number
}

export interface RegisterImportRow {
  /** Row number as the spreadsheet shows it. */
  row: number
  key: string
  outcome: 'new' | 'changed' | 'unchanged' | 'refused'
  reason?: string | null
  changes: { field: string; old: string; new: string }[]
}

export interface RegisterImportPreview {
  /** Send back with the same file to confirm exactly this preview. */
  fingerprint: string
  totals: RegisterImportTotals
  rows: RegisterImportRow[]
}

/** Download a register as an .xlsx, or its headings only to fill in and import. */
export async function downloadRegister(orgId: string, register: RegisterKey, template = false): Promise<void> {
  const response = await apiFetchRaw(
    `/organizations/${orgId}/registers/${register}/export${template ? '?template=true' : ''}`
  )
  const disposition = response.headers.get('Content-Disposition') || ''
  const filename = disposition.match(/filename="?([^";]+)"?/)?.[1] ?? `${register}.xlsx`

  const url = URL.createObjectURL(await response.blob())
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** What importing this file would do. Writes nothing. */
export async function previewRegisterImport(
  orgId: string,
  register: RegisterKey,
  file: File
): Promise<RegisterImportPreview> {
  const body = new FormData()
  body.append('file', file)
  const response = await apiFetchRaw(`/organizations/${orgId}/registers/${register}/import/preview`, {
    method: 'POST',
    body,
  })
  return response.json()
}

/** Write what the preview showed. Refused if the file or the register has changed since. */
export async function importRegister(
  orgId: string,
  register: RegisterKey,
  file: File,
  fingerprint: string
): Promise<{ totals: RegisterImportTotals }> {
  const body = new FormData()
  body.append('file', file)
  body.append('fingerprint', fingerprint)
  const response = await apiFetchRaw(`/organizations/${orgId}/registers/${register}/import`, {
    method: 'POST',
    body,
  })
  return response.json()
}
