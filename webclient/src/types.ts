// SPDX-License-Identifier: AGPL-3.0-only
export type EvidenceId = string
export type ControlId = string
export type SystemId = string

/**
 * NIST CSF 2.0 functions
 */
export type NistCsfFunction = 'Identify' | 'Protect' | 'Detect' | 'Respond' | 'Recover' | 'Govern'

/**
 * PPTDF Applicability flags (People, Process, Technology, Data, Facility)
 */
export interface PPTDFApplicability {
  people: boolean
  process: boolean
  technology: boolean
  data: boolean
  facility: boolean
}

/**
 * C|P-CMM Maturity Model guidance (6 levels)
 * Provides implementation roadmaps at each maturity level
 */
export interface CMMaturityGuidance {
  level_0?: string  // Not Performed
  level_1?: string  // Performed Informally
  level_2?: string  // Planned & Tracked
  level_3?: string  // Well Defined
  level_4?: string  // Quantitatively Controlled
  level_5?: string  // Continuously Improving
}

/**
 * Business Size Guidance for control implementation
 * Based on BLS Firm Size Classes
 */
export interface BusinessSizeGuidance {
  micro_small?: string   // <10 staff (Classes 1-2)
  small?: string         // 10-49 staff (Classes 3-4)
  medium?: string        // 50-249 staff (Classes 5-6)
  large?: string         // 250-999 staff (Classes 7-8)
  enterprise?: string    // >1000 staff (Class 9)
}

/** An organisation's recorded business size — one of the guidance keys. */
export type BusinessSizeKey = keyof BusinessSizeGuidance

/**
 * SCRM Focus tiers for supply chain risk management
 */
export interface SCRMFocus {
  tier1_strategic?: boolean
  tier2_operational?: boolean
  tier3_tactical?: boolean
}

/**
 * Risk and Threat Mapping from SCF 2025.4
 * Maps controls to specific risk codes (R-XX-N) and threat codes (NT-N, MT-N)
 * Risk Categories: AC (Access), AM (Asset Mgmt), BC (Business Continuity),
 *                  EX (External), GV (Governance), IR (Incident Response),
 *                  SA (Situational Awareness), SC (Supply Chain)
 * Threat Categories: NT (Natural Threats), MT (Malicious Threats)
 */
export interface RiskThreatMapping {
  risk_codes?: string[]      // e.g., ['R-AC-1', 'R-AM-2', 'R-GV-1']
  threat_codes?: string[]    // e.g., ['NT-1', 'MT-5', 'MT-12']
  /** Publisher's rating per code ('likely' | 'possible') on 2026.3+ catalogues; absent before. */
  risk_ratings?: Record<string, string> | null
  threat_ratings?: Record<string, string> | null
}

/**
 * Assessment Objective from SCF 2025.4
 * Used for audit/compliance testing of controls
 */
export type AssessmentObjectiveId = string

export interface AssessmentObjective {
  ao_id: AssessmentObjectiveId          // SCF AO # (e.g., 'GOV-01_A01')
  scf_id: ControlId                     // Parent control ID (e.g., 'GOV-01')
  objective_text: string                // Full assessment objective description
  pptdf_applicability?: PPTDFApplicability
  ao_origins?: string                   // Source standards (SCF Created, CMMC, NIST, etc.)
  notes?: string                        // Notes / Errata
  assessment_rigor?: number             // Rigor level (1-3)
  scf_defined_parameters?: string       // SDP - parameters defined by SCF
  org_defined_parameters?: string       // ODP - parameters to be defined by organization
  // Framework-specific AO mappings
  cmmc_level1_ao?: string
  dhs_ztcf_ao?: string
  nist_800_53a?: string
  nist_800_171a?: string
  nist_800_171a_r3?: string
  nist_800_172a?: string
  // Assessment execution fields
  asset_type?: string                   // examine/interview/test
  assessment_procedure?: string
  expected_results?: string
}

export interface AssessmentObjectivesFile {
  objectives: AssessmentObjective[]
}

/**
 * Control guidance from SCF catalog.
 * Note: Migrated from CCF to SCF in v4.0.0. scf_id replaces ccf_id.
 */
export interface ControlGuidance {
  scf_id: ControlId
  scf_domain: string
  control_name: string
  control_description: string
  // SCF-specific fields (v4.0.0)
  control_question?: string
  validation_cadence?: string
  evidence_requests?: EvidenceId[]
  control_weighting?: number
  pptdf_applicability?: PPTDFApplicability
  nist_csf_function?: NistCsfFunction
  framework_mappings?: Record<string, string[]>
  // SCF 2025.4 extended fields (v4.1.0)
  cmm_maturity?: CMMaturityGuidance
  business_size_guidance?: BusinessSizeGuidance
  scrm_focus?: SCRMFocus
  risk_threat_mapping?: RiskThreatMapping
  // Legacy CCF fields (may be present in transitional data)
  control_theme?: string
  control_type?: string
  policy_standard?: string
  implementation_guidance?: string
  testing_procedure?: string
  audit_artifacts?: EvidenceId[]
}

export interface ControlGuidanceFile {
  controls: ControlGuidance[]
}

export interface MappingRefs {
  [framework: string]: string[]
}

/**
 * Control to framework mappings file.
 * Note: In SCF v4, mappings are embedded in controls. This interface is for legacy compatibility.
 */
export interface ControlsMappingFile {
  [scf_id: ControlId]: MappingRefs
}

export interface FrameworkNameMap {
  [frameworkRefId: string]: string
}

/**
 * Evidence Request List entry.
 * Note: SCF v4 uses area_of_focus/artifact_title. Legacy fields retained for compatibility.
 */
export interface ERLEntry {
  // SCF v4 fields
  evidence_id?: EvidenceId
  area_of_focus?: string
  artifact_title?: string
  artifact_description?: string
  control_mappings?: ControlId[]
  // Legacy CCF fields (for compatibility). `evidence_domain` and
  // `evidence_title` are still read as fallbacks by `loaders.enrichControl` and
  // `ControlScoping`. `collection_interfaces` is NOT here: the bulk evidence
  // endpoint never emitted it — `database_stats.py` calls it a "Legacy CCF
  // concept, not in SCF" — so every consumer was joining against a field that
  // was always undefined and returning an empty list (#789).
  evidence_domain?: string
  evidence_title?: string
}

export interface ERLFile {
  [evidenceId: EvidenceId]: ERLEntry
}

// ============================================================================
// Collection Interfaces Types (from Catalog v0.2.0)
// ============================================================================

export type CatalogCollectionMethod = 'api' | 'export' | 'manual' | 'webhook' | 'log_query' | 'scheduled_report' | 'agent'
export type AutomationPotential = 'high' | 'medium' | 'low'
export type CatalogSystemType =
  | 'cloud_provider'
  | 'identity_provider'
  | 'cmdb'
  | 'vulnerability_scanner'
  | 'security_tool'
  | 'siem'
  | 'pam_tool'
  | 'iga_platform'
  | 'ticketing'
  | 'code_repository'
  | 'backup_system'
  | 'network_scanner'
  | 'patch_management'
  | 'security_testing'
  | 'logging'
  | 'monitoring'
  | 'grc_platform'
  | 'hr_system'
  | 'spreadsheet'
  | 'document_management'
  | 'manual'

export interface CollectionInterface {
  domain: string
  title: string
  description?: string
  system_types: CatalogSystemType[]
  collection_method: CatalogCollectionMethod
  data_formats?: string[]
  typical_fields?: string[]
  example_systems?: string[]
  automation_potential?: AutomationPotential
  frequency_recommendation?: string
  maturity_range?: { min: EvidenceMaturityLevel; max: EvidenceMaturityLevel }
}

export interface CollectionInterfacesFile {
  [interfaceId: string]: CollectionInterface
}

// ============================================================================
// Evidence Templates Types (Issue #326 — Evidence Coaching Layer)
// ============================================================================

export interface EvidenceTemplateGuidance {
  summary: string
  acceptable_formats: string[]
  good_examples: string[]
  bad_examples: string[]
  redaction_warnings: string[]
  freshness: string
  auditor_tip: string
}

export interface EvidenceTemplate {
  evidence_id: EvidenceId
  title: string
  guidance: EvidenceTemplateGuidance
}

export interface EvidenceTemplatesFile {
  [evidenceId: EvidenceId]: EvidenceTemplate
}

export interface ResolvedArtifact {
  id: EvidenceId
  title: string
  domain: string
}

export interface EnrichedControl extends ControlGuidance {
  artifactsResolved: ResolvedArtifact[]
  frameworksResolved: {
    [framework: string]: string[]
  }
  frameworksCount: number
}

// Scoped Controls Types
export type ImplementationStatus =
  | 'not_started'
  | 'in_progress'
  | 'implemented'
  | 'ready_for_review'
  | 'monitored'
  | 'at_risk'
  | 'not_applicable'
  | 'deferred'

export type Priority = 'critical' | 'high' | 'medium' | 'low'

// SCF C|P-CMM Maturity Levels (L0-L5) for Controls
export type MaturityLevel =
  | 'L0'  // Not Performed
  | 'L1'  // Performed Informally
  | 'L2'  // Planned & Tracked
  | 'L3'  // Well Defined
  | 'L4'  // Quantitatively Controlled
  | 'L5'  // Continuously Improving

// Evidence Collection Maturity Levels (L0-L5)
// Measures the maturity of evidence collection processes
export type EvidenceMaturityLevel =
  | 'L0'  // Non-Existent
  | 'L1'  // Ad Hoc
  | 'L2'  // Developing
  | 'L3'  // Defined
  | 'L4'  // Managed
  | 'L5'  // Optimising

export interface RelatedDocument {
  id: string
  url?: string
}

export interface EvidenceTracking {
  id?: string  // Database UUID
  is_tracked?: boolean
  /**
   * Server-derived: does at least one in-scope control list this evidence in
   * its evidence_requests? False on a tracked row means the collector is
   * running for nothing (orphaned by a scope change). Absent on legacy payloads.
   */
  required_by_scope?: boolean
  method_of_collection?: string
  collecting_system?: string
  /**
   * Canonical assignee. This is the column the task generator, the due-date
   * notifier and the work queue read; before #781 nothing in the UI could write
   * it, so every generated task was unassigned and invisible. Empty string means
   * "unassign" and is sent to the API as null.
   */
  assigned_user_id?: string | null
  /** Accountable owner. Used as the task assignee when assigned_user_id is unset. */
  owner_user_id?: string | null
  /** Server-resolved assignee, for rendering a name without a second request. */
  assigned_user?: UserSimple | null
  /** Server-resolved accountable owner. */
  owner_user?: UserSimple | null
  frequency?: string
  comments?: string
  maturity_level?: EvidenceMaturityLevel  // Evidence collection maturity (L0-L5)
}

/**
 * Scoped control with organization-specific implementation details.
 * Note: Migrated from CCF to SCF in v4.0.0. scf_id replaces ccf_id.
 */
export interface ScopedControl {
  id?: string  // Database UUID
  scf_id: ControlId
  selected: boolean
  selection_reason?: string
  out_of_scope_justification?: string
  scope_override?: 'include' | 'exclude' | null
  scope_override_reason?: string
  scope_override_set_at?: string
  scope_override_set_by?: string
  /** Stamped when the control re-enters scope; drives assessment_stale. */
  scope_restored_at?: string
  /** Stamped when implementation_status or maturity_level was last written. */
  assessment_recorded_at?: string
  /**
   * Server-derived: the control was re-scoped after its status/maturity was
   * last recorded, so those values pre-date the current scope.
   */
  assessment_stale?: boolean
  frameworks_driving_selection?: string[]
  implementation_status?: ImplementationStatus
  priority?: Priority
  /**
   * DEPRECATED legacy free-text owner label. Nothing writes it any more —
   * ownership is the accountable team assignment (Users → Teams). Kept so
   * historical values still deserialize.
   */
  owner?: string
  assigned_to?: string
  maturity_level?: MaturityLevel
  /** PIG R5: this control's own target, replacing its domain's; null inherits. */
  target_maturity_override?: MaturityLevel | null
  target_maturity_reason?: string | null
  target_date?: string
  completion_date?: string
  implementation_notes?: string
  evidence_refs?: EvidenceId[]
  related_documentation?: RelatedDocument[]
  custom_fields?: Record<string, any>
  // SCF-specific fields (v4.0.0)
  control_weighting?: number
  validation_cadence?: string
  nist_csf_function?: NistCsfFunction
  control_question?: string
  pptdf_people?: boolean
  pptdf_process?: boolean
  pptdf_technology?: boolean
  pptdf_data?: boolean
  pptdf_facility?: boolean
}

export interface OrganizationInfo {
  name: string
  id: string
  created_at: string
  updated_at: string
}

export interface ScopingMetadata {
  version?: string
  total_controls?: number
  total_selected: number
  total_implemented: number
  last_updated?: string
}

export interface ScopedControlsFile {
  organizationId?: string  // Database UUID
  organization: OrganizationInfo
  scoped_controls: ScopedControl[]
  evidence_tracking: Record<EvidenceId, EvidenceTracking>
  metadata: ScopingMetadata
}

// ============================================================================
// System Registry Types
// ============================================================================

export type SystemType =
  | 'cloud_provider'
  | 'identity_provider'
  | 'ticketing'
  | 'logging'
  | 'security_tool'
  | 'code_repository'
  | 'document_management'
  | 'endpoint_management'
  | 'vulnerability_management'
  | 'email_security'
  | 'security_awareness'
  | 'password_manager'
  | 'communication'
  | 'hr_system'
  | 'custom'

export type SystemStatus = 'active' | 'inactive' | 'deprecated'

export interface UserSimple {
  id: string
  email: string
  display_name?: string
}

/**
 * Lightweight vendor reference embedded on a linked System.
 * Mirrors the backend ``linked_vendor`` payload — just enough to display
 * and re-select a vendor without loading the full Vendor record.
 */
export interface VendorSimple {
  id: string
  name: string
  website?: string | null
  category?: string | null
  status?: string | null
}

export type SystemCriticality = 'low' | 'medium' | 'high' | 'critical'

export const SYSTEM_CRITICALITY_LABELS: Record<SystemCriticality, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  critical: 'Critical',
}

export interface System {
  id: SystemId
  organization_id: string
  name: string
  system_type: SystemType
  category?: string
  description?: string
  vendor?: string
  status: SystemStatus
  connection_config?: Record<string, any>
  catalog_template_id?: number | null
  // Vendor-system cohesion: canonical link to a Vendor record. ``vendor`` (above)
  // remains the legacy free-text label for display back-compat.
  vendor_id?: string | null
  linked_vendor?: VendorSimple | null
  // PIG R4: boundary and recovery record. null means not recorded; for
  // in_scope, null means nobody has decided yet.
  in_scope?: boolean | null
  criticality?: SystemCriticality | null
  rto_hours?: number | null
  rpo_hours?: number | null
  data_classification?: DataClassification | null
  hosting_location?: string | null
  created_at: string
  updated_at: string
  created_by_user_id?: string
  updated_by_user_id?: string
  created_by?: UserSimple
  updated_by?: UserSimple
}

export interface SystemInput {
  name: string
  system_type: SystemType
  category?: string
  description?: string
  vendor?: string
  status?: SystemStatus
  connection_config?: Record<string, any>
  catalog_template_id?: number | null
  vendor_id?: string | null
  in_scope?: boolean | null
  criticality?: SystemCriticality | null
  rto_hours?: number | null
  rpo_hours?: number | null
  data_classification?: DataClassification | null
  hosting_location?: string | null
}

export interface SystemUpdate {
  name?: string
  system_type?: SystemType
  category?: string
  description?: string
  vendor?: string
  status?: SystemStatus
  connection_config?: Record<string, any>
  catalog_template_id?: number | null
  vendor_id?: string | null
  in_scope?: boolean | null
  criticality?: SystemCriticality | null
  rto_hours?: number | null
  rpo_hours?: number | null
  data_classification?: DataClassification | null
  hosting_location?: string | null
}

// ============================================================================
// System Evidence Capability Types
// ============================================================================

export type CapabilityStatus = 'potential' | 'configured' | 'active'
export type ConfidenceLevel = 'high' | 'medium' | 'low'
export type CollectionMethod = 'api' | 'export' | 'manual' | 'webhook' | 'scheduled' | 'integration'

export interface SystemEvidenceCapability {
  id: string
  system_id: SystemId
  evidence_id: EvidenceId
  capability_status: CapabilityStatus
  collection_method?: CollectionMethod
  confidence_level: ConfidenceLevel
  data_format?: string
  notes?: string
  created_at: string
  updated_at: string
  created_by_user_id?: string
  updated_by_user_id?: string
  created_by?: UserSimple
  updated_by?: UserSimple
  system?: SystemSimple
}

export interface SystemSimple {
  id: SystemId
  name: string
  system_type: SystemType
  vendor?: string
  status: SystemStatus
}

export interface CapabilityInput {
  evidence_id: EvidenceId
  capability_status?: CapabilityStatus
  collection_method?: CollectionMethod
  confidence_level?: ConfidenceLevel
  data_format?: string
  notes?: string
}

export interface CapabilityUpdate {
  capability_status?: CapabilityStatus
  collection_method?: CollectionMethod
  confidence_level?: ConfidenceLevel
  data_format?: string
  notes?: string
}

// Extended EvidenceTracking with system reference
export interface EvidenceTrackingWithSystem extends EvidenceTracking {
  system_id?: SystemId
  system?: SystemSimple
}

// ============================================================================
// Evidence Collection Suggestions Types
// ============================================================================

export interface CapableSystemInfo {
  system_id: SystemId
  name: string
  system_type: SystemType
  vendor?: string
  capability_status: CapabilityStatus
  collection_method?: CollectionMethod
  confidence_level: ConfidenceLevel
  notes?: string
}

export interface EvidenceRecommendation {
  system_id: SystemId
  system_name: string
  reason: string
}

export interface EvidenceSuggestionsResponse {
  evidence_id: EvidenceId
  currently_tracking?: string
  current_system_id?: SystemId
  capable_systems: CapableSystemInfo[]
  recommendation?: EvidenceRecommendation
  has_suggestions: boolean
  collection_guidance?: CollectionGuidanceResponse
}

// ============================================================================
// Collection Recipe Types
// ============================================================================

export interface RecipeStep {
  step: number
  action: string
  permissions_required?: string
  security_note?: string
  audit_note?: string
  vendor_docs_url?: string
}

export type RecipeSource = 'curated' | 'ai_generated'

export interface CollectionRecipe {
  title: string
  estimated_time?: string
  frequency?: string
  steps: RecipeStep[]
  source?: RecipeSource
}

export type RecipeConfidence = 'system_specific' | 'vendor_generic' | 'type_generic'

export type RecipeMatchedVia = 'template' | 'alias' | 'fallback' | 'none'

export interface CollectionGuidanceResponse {
  system_id: string
  system_name: string
  system_type: string
  vendor?: string
  current_maturity: EvidenceMaturityLevel
  recipe?: CollectionRecipe
  recipe_confidence: RecipeConfidence
  matched_via?: RecipeMatchedVia
  maturity_appropriate_methods: { id: string; title: string; collection_method: string }[]
  next_level_preview?: CollectionRecipe
  alternatives_count: number
}

// ============================================================================
// System Catalog Types (systems knowledge catalog — template picker)
// ============================================================================

export interface SystemCatalogTemplate {
  id: number
  slug: string
  name: string
  vendor: string
  system_type: SystemType
  category?: string
  description?: string
  website?: string
  logo_hint?: string
  is_fallback: boolean
  recipe_levels: string[]
}

export interface RecipeGenerationStatus {
  status: 'idle' | 'queued' | 'running' | 'completed' | 'failed'
  error?: string
  template_id?: number
  updated_at?: string
}

// ============================================================================
// Recipe Feedback Types
// ============================================================================

export type RecipeFeedbackType = 'helpful' | 'not_matching'

export interface RecipeFeedbackCreate {
  system_type: string
  vendor?: string
  feedback_type: RecipeFeedbackType
  maturity_level: EvidenceMaturityLevel
}

// ============================================================================
// Evidence Gap Analysis Types
// ============================================================================

export interface EvidenceGapItem {
  evidence_id: EvidenceId
  evidence_title?: string
  required_by_controls: ControlId[]
  capable_systems: string[]
  capable_system_ids: SystemId[]
  recommended_action?: string
}

export interface EvidenceGapsResponse {
  total_gaps: number
  total_tracked: number
  total_evidence: number
  coverage_percentage: number
  gaps: EvidenceGapItem[]
  /** Tracked evidence no in-scope control asks for (orphaned by scope changes). */
  tracked_not_required?: string[]
  /** Required evidence that is tracked but names no collecting system. Counted as tracked, not as a gap. */
  tracked_without_system?: string[]
}

// ============================================================================
// Framework Readiness Types
// ============================================================================

export type ReadinessGrade = 'excellent' | 'good' | 'fair' | 'needs-work'

export interface FrameworkMappingInput {
  controls: ControlId[]
  evidence: EvidenceId[]
}

export interface FrameworkReadinessRequest {
  frameworks: Record<string, FrameworkMappingInput>
}

export interface FrameworkReadinessItem {
  framework_name: string
  total_controls: number
  selected_controls: number
  implemented_controls: number
  in_progress_controls: number
  at_risk_controls: number
  not_started_controls: number
  total_evidence: number
  tracked_evidence: number
  implementation_score: number  // 0-100
  evidence_score: number        // 0-100
  readiness_score: number       // 0-100
  readiness_grade: ReadinessGrade
}

export interface FrameworkReadinessResponse {
  organization_id: string
  calculation_weights: {
    implementation: number
    evidence: number
  }
  frameworks: FrameworkReadinessItem[]
}

// ============================================================================
// Consultant Portal Types
// ============================================================================

/**
 * Consultant profile with associated client organisations
 */
export interface ConsultantProfile {
  id: string
  user_id: string
  email: string
  display_name: string
  is_consultant: boolean
  client_organizations: string[]  // Organization IDs
  created_at: string
  updated_at: string
}

/**
 * Summary of a client organisation for consultant dashboard
 */
export interface ClientSummary {
  organization_id: string
  organization_name: string
  awaiting_admin?: boolean
  framework_readiness_percent: number
  controls_implemented: number
  controls_total: number
  controls_in_progress: number
  controls_at_risk: number
  evidence_tracked: number
  evidence_total: number
  last_activity_date: string
  last_activity_by?: string
  primary_framework?: string
  /** Consultant relationship status: active, suspended or pending. */
  status?: string
}

/**
 * Invitation to join an organisation as a client
 */
export interface ConsultantInvite {
  id: string
  email: string
  organization_name: string
  organization_id?: string
  invited_by_email: string
  invited_by_name?: string
  status: 'pending' | 'accepted' | 'expired' | 'cancelled'
  created_at: string
  expires_at: string
}

/**
 * Cross-organisation comparison metrics
 */
export interface OrgComparisonMetric {
  organization_id: string
  organization_name: string
  readiness_score: number
  implementation_score: number
  evidence_score: number
  controls_selected: number
  controls_implemented: number
  maturity_average: number
}

// ============================================================================
// Risk Assessment Types
// ============================================================================

/**
 * Treatment workflow status for risk assessments
 */
export type TreatmentStatus =
  | 'identified'
  | 'analysed'
  | 'treating'
  | 'treated'
  | 'accepted'
  | 'monitoring'

/**
 * Risk level based on likelihood × impact score
 */
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical'

/**
 * Risk category key: the middle segment of an SCF risk code (R-GV-1 → GV),
 * ORG for the organisation's custom risks. The set comes from the catalogue
 * the server holds (GET /api/catalog/risks), not from a fixed list.
 */
export type RiskCategory = string

/**
 * One SCF Risk Catalog (or Threat Catalog) entry, as GET /api/catalog/risks
 * serves it. The catalogue is seeded from the SCF workbook on the server;
 * nothing of its text is bundled with the client.
 */
export interface RiskCodeInfo {
  category: RiskCategory
  title: string
  description: string
  /** The code this risk carried in the previous catalogue, when renumbered. */
  old_code?: string | null
  status?: 'active' | 'deprecated' | string
  nist_csf_function?: string | null
}

/**
 * Risk category information
 */
export interface RiskCategoryInfo {
  name: string
  color: string
}

/**
 * The risk (or threat) catalogue as the web client renders it: categories
 * keyed by RiskCategory, codes keyed by code. Served by GET /api/catalog/risks
 * and /api/catalog/threats; the register merges custom risks into a copy.
 */
export interface RiskCodesFile {
  categories: Partial<Record<RiskCategory, RiskCategoryInfo>>
  codes: Record<string, RiskCodeInfo>
  /** The SCF release the catalogue came from; null when none is loaded. */
  catalog_version?: string | null
  total?: number
}

/**
 * Custom risk definition from the database
 */
export interface CustomRiskDefinition {
  id: string
  organization_id: string
  risk_code: string
  title: string
  description: string
  category_name: string
  category_color: string
  created_at: string
  updated_at: string
  created_by_user_id?: string | null
}

/**
 * Input for creating a custom risk
 */
export interface CustomRiskCreate {
  title: string
  description: string
  category_name?: string
  category_color?: string
}

/**
 * Input for updating a custom risk definition
 */
export interface CustomRiskUpdate {
  title?: string
  description?: string
  category_name?: string
  category_color?: string
}

/**
 * Risk assessment record from database
 */
export interface RiskAssessment {
  id: string
  organization_id: string
  risk_code: string

  // Inherent risk (1-5 scale)
  likelihood?: number | null
  impact?: number | null

  // Residual risk (1-5 scale)
  residual_likelihood?: number | null
  residual_impact?: number | null

  // Treatment workflow
  treatment_status: TreatmentStatus
  treatment_plan?: string | null
  treatment_due_date?: string | null

  // Ownership
  owner_user_id?: string | null
  owner?: UserSimple | null

  // Review tracking
  next_review_date?: string | null
  notes?: string | null

  // Computed fields
  inherent_risk_score?: number | null
  residual_risk_score?: number | null
  inherent_risk_level?: RiskLevel | null
  residual_risk_level?: RiskLevel | null

  // Audit
  created_at: string
  updated_at: string
  created_by_user_id?: string | null
  updated_by_user_id?: string | null

  // Recorded acceptance (PIG R7). Set only through the acceptance endpoint,
  // which records the approving admin. acceptance_state is null unless the
  // risk is accepted.
  accepted_by?: string | null
  accepted_at?: string | null
  acceptance_rationale?: string | null
  acceptance_expires_on?: string | null
  acceptance_state?: AcceptanceState | null
}

/**
 * Server's verdict on an accepted risk: an approval in force, one whose expiry
 * has passed, or an acceptance no admin has approved.
 */
export type AcceptanceState = 'approved' | 'expired' | 'unapproved'

/** PUT …/risk-assessments/{code}/acceptance. The approver is the caller. */
export interface RiskAcceptanceRequest {
  rationale: string
  /** YYYY-MM-DD, after today. */
  expires_on: string
}

/**
 * Input for creating/updating a risk assessment
 */
export interface RiskAssessmentInput {
  risk_code: string
  likelihood?: number | null
  impact?: number | null
  residual_likelihood?: number | null
  residual_impact?: number | null
  treatment_status?: TreatmentStatus
  treatment_plan?: string | null
  treatment_due_date?: string | null
  owner_user_id?: string | null
  next_review_date?: string | null
  notes?: string | null
}

/**
 * Input for partially updating a risk assessment
 */
export interface RiskAssessmentUpdate {
  likelihood?: number | null
  impact?: number | null
  residual_likelihood?: number | null
  residual_impact?: number | null
  treatment_status?: TreatmentStatus
  treatment_plan?: string | null
  treatment_due_date?: string | null
  owner_user_id?: string | null
  next_review_date?: string | null
  notes?: string | null
}

/**
 * A single cell in the 5x5 risk matrix
 */
export interface RiskMatrixCell {
  likelihood: number
  impact: number
  score: number
  level: RiskLevel
  risk_codes: string[]
  count: number
}

/**
 * Response for risk matrix endpoint
 */
export interface RiskMatrixResponse {
  organization_id: string
  matrix_type: 'inherent' | 'residual'
  cells: RiskMatrixCell[]
  total_assessed: number
  total_unassessed: number
  by_level: Record<RiskLevel, number>
}

/**
 * Summary statistics for risk assessments
 */
export interface RiskSummaryResponse {
  organization_id: string
  total_risks: number
  assessed_risks: number
  unassessed_risks: number

  // By level (inherent)
  inherent_low: number
  inherent_medium: number
  inherent_high: number
  inherent_critical: number

  // By level (residual)
  residual_low: number
  residual_medium: number
  residual_high: number
  residual_critical: number

  // By treatment status
  by_treatment_status: Record<string, number>
}

/**
 * Risk threshold configuration for an organisation
 */
export interface RiskThresholds {
  lowMax: number
  mediumMax: number
  highMax: number
}

/**
 * Organisation risk profile from the backend
 */
export interface RiskProfile {
  id: string
  organization_id: string
  low_max: number
  medium_max: number
  high_max: number
  acceptable_risk_level: RiskLevel
  auto_escalate_above: RiskLevel
  required_vendor_certifications: string
  preferred_vendor_certifications: string
  vendor_auto_approve_max: number
  vendor_auto_reject_min: number
  created_at: string
  updated_at: string
  updated_by_user_id?: string | null
}

/**
 * Input for updating a risk profile
 */
export interface RiskProfileUpdate {
  low_max?: number
  medium_max?: number
  high_max?: number
  acceptable_risk_level?: RiskLevel
  auto_escalate_above?: RiskLevel
  required_vendor_certifications?: string
  preferred_vendor_certifications?: string
  vendor_auto_approve_max?: number
  vendor_auto_reject_min?: number
}

/** Default risk thresholds matching backend defaults */
export const DEFAULT_RISK_THRESHOLDS: RiskThresholds = {
  lowMax: 4,
  mediumMax: 9,
  highMax: 16,
}

/**
 * Helper function to get risk level from score
 */
export function getRiskLevel(score: number, thresholds?: RiskThresholds): RiskLevel {
  const t = thresholds ?? DEFAULT_RISK_THRESHOLDS
  if (score <= t.lowMax) return 'low'
  if (score <= t.mediumMax) return 'medium'
  if (score <= t.highMax) return 'high'
  return 'critical'
}

/**
 * Helper function to get risk level color
 */
export function getRiskLevelColor(level: RiskLevel): string {
  switch (level) {
    case 'low': return '#22c55e'      // Green
    case 'medium': return '#eab308'   // Yellow
    case 'high': return '#f97316'     // Orange
    case 'critical': return '#ef4444' // Red
  }
}

/**
 * Likelihood labels for the 5-point scale
 */
export const LIKELIHOOD_LABELS: Record<number, string> = {
  1: 'Rare',
  2: 'Unlikely',
  3: 'Possible',
  4: 'Likely',
  5: 'Almost Certain'
}

/**
 * Impact labels for the 5-point scale
 */
export const IMPACT_LABELS: Record<number, string> = {
  1: 'Insignificant',
  2: 'Minor',
  3: 'Moderate',
  4: 'Major',
  5: 'Catastrophic'
}

/**
 * Treatment status labels
 */
export const TREATMENT_STATUS_LABELS: Record<TreatmentStatus, string> = {
  identified: 'Identified',
  analysed: 'Analysed',
  treating: 'Treating',
  treated: 'Treated',
  accepted: 'Accepted',
  monitoring: 'Monitoring'
}

// ============================================================================
// Vendor Management Types (TPRM)
// ============================================================================

/**
 * Vendor status workflow
 */
export type VendorStatus =
  | 'prospect'
  | 'active'
  | 'under_review'
  | 'approved'
  | 'suspended'
  | 'offboarded'

/**
 * Vendor criticality level
 */
export type VendorCriticality = 'low' | 'medium' | 'high' | 'critical'

/**
 * Vendor assessment type (unified). AI-triggered assessments use
 * 'initial' | 'annual' | 'adhoc'; legacy manual rows may carry the older values.
 */
export type VendorAssessmentType = 'initial' | 'annual' | 'adhoc' | 'periodic' | 'triggered' | 'follow_up'

/**
 * AI assessment types accepted by the trigger endpoint
 */
export type VendorAIAssessmentType = 'initial' | 'annual' | 'adhoc'

/**
 * Vendor assessment status (unified). AI job rows use
 * 'pending' | 'running' | 'completed' | 'failed'; legacy manual rows may
 * carry the older workflow values.
 */
export type VendorAssessmentStatusType =
  | 'pending'
  | 'running'
  | 'failed'
  | 'scheduled'
  | 'in_progress'
  | 'completed'
  | 'cancelled'

/**
 * Annual review status derived by the backend from next_review_date
 */
export type VendorReviewStatus = 'ok' | 'due_soon' | 'overdue'

/**
 * Provenance for the vendor's authoritative risk score
 */
export interface VendorRiskProvenance {
  assessment_id: string
  scored_at: string | null
}

/**
 * Vendor certification status
 */
export type VendorCertificationStatusType = 'valid' | 'expired' | 'revoked' | 'pending'

/**
 * Data classification levels
 */
export type DataClassification = 'public' | 'internal' | 'confidential' | 'restricted'

export const DATA_CLASSIFICATION_LABELS: Record<DataClassification, string> = {
  public: 'Public',
  internal: 'Internal',
  confidential: 'Confidential',
  restricted: 'Restricted',
}

/**
 * Vendor record from database
 */
export interface Vendor {
  id: string
  organization_id: string
  name: string
  description?: string | null
  website?: string | null
  category?: string | null
  status: VendorStatus
  criticality: VendorCriticality
  contact_name?: string | null
  contact_email?: string | null
  contact_phone?: string | null
  contract_start_date?: string | null
  contract_end_date?: string | null
  contract_value?: number | null
  risk_score?: number | null
  risk_level?: string | null
  data_classification?: DataClassification | null
  data_location?: string | null
  flow_down_requirements?: string | null
  shared_responsibility_note?: string | null
  // #1321: public subprocessor listing on the trust portal (absent on older API responses)
  is_subprocessor?: boolean
  subprocessor_purpose?: string | null
  subprocessor_location?: string | null
  created_at: string
  updated_at: string
  created_by_user_id?: string | null
  updated_by_user_id?: string | null
  created_by?: UserSimple | null
  updated_by?: UserSimple | null
  // Risk provenance + annual review loop
  risk_score_source?: string | null
  risk_scored_at?: string | null
  next_review_date?: string | null
  review_status?: VendorReviewStatus | null
  risk_provenance?: VendorRiskProvenance | null
}

/**
 * Input for creating a new vendor
 */
export interface VendorInput {
  name: string
  description?: string | null
  website?: string | null
  category?: string | null
  status?: VendorStatus
  criticality?: VendorCriticality
  contact_name?: string | null
  contact_email?: string | null
  contact_phone?: string | null
  contract_start_date?: string | null
  contract_end_date?: string | null
  contract_value?: number | null
  risk_score?: number | null
  risk_level?: string | null
  data_classification?: DataClassification | null
  data_location?: string | null
  flow_down_requirements?: string | null
  shared_responsibility_note?: string | null
  is_subprocessor?: boolean
  subprocessor_purpose?: string | null
  subprocessor_location?: string | null
}

/**
 * Input for partially updating a vendor
 */
export interface VendorUpdate {
  name?: string
  description?: string | null
  website?: string | null
  category?: string | null
  status?: VendorStatus
  criticality?: VendorCriticality
  contact_name?: string | null
  contact_email?: string | null
  contact_phone?: string | null
  contract_start_date?: string | null
  contract_end_date?: string | null
  contract_value?: number | null
  risk_score?: number | null
  risk_level?: string | null
  data_classification?: DataClassification | null
  data_location?: string | null
  flow_down_requirements?: string | null
  shared_responsibility_note?: string | null
  // Omit to keep the stored value; null is refused by the API
  is_subprocessor?: boolean
  subprocessor_purpose?: string | null
  subprocessor_location?: string | null
}

/**
 * Vendor assessment record
 */
export interface VendorAssessment {
  id: string
  vendor_id: string
  assessment_type: VendorAssessmentType
  assessment_date: string
  status: VendorAssessmentStatusType
  confidentiality_score?: number | null
  integrity_score?: number | null
  availability_score?: number | null
  breach_score?: number | null
  certification_score?: number | null
  cve_score?: number | null
  regulatory_score?: number | null
  data_handling_score?: number | null
  likelihood?: number | null
  impact?: number | null
  final_risk_score?: number | null
  risk_level?: string | null
  ai_analysis?: string | null
  findings?: string | null
  risk_rating?: string | null
  next_assessment_date?: string | null
  assessor_user_id?: string | null
  assessor?: UserSimple | null
  created_at: string
  updated_at: string
  created_by_user_id?: string | null
  updated_by_user_id?: string | null
  created_by?: UserSimple | null
  updated_by?: UserSimple | null
  // Inherent vs residual risk
  inherent_risk_score?: number | null
  inherent_risk_level?: string | null
  control_effectiveness_pct?: number | null
  // AI assessment job tracking (null for legacy/manual rows)
  job_id?: string | null
  started_at?: string | null
  completed_at?: string | null
  error_message?: string | null
  triggered_by_user_id?: string | null
  // Assessment inputs
  data_role?: string | null
  services_used?: string | null
  client_name?: string | null
  additional_context?: string | null
  // AI assessment outcome + report
  rag_status?: VendorRAGStatus | null
  recommendation?: VendorRecommendation | null
  executive_summary?: string | null
  report_markdown?: string | null
  report_json?: Record<string, unknown> | null
  research_sources?: string[] | null
  processing_time_ms?: number | null
  // True for the canned report returned when no AI key is set; it rates nothing
  is_sample?: boolean
}

/**
 * Vendor certification record
 */
export interface VendorCertification {
  id: string
  vendor_id: string
  certification_name: string
  certification_body?: string | null
  certificate_number?: string | null
  status: VendorCertificationStatusType
  issue_date?: string | null
  expiry_date?: string | null
  scope?: string | null
  verification_url?: string | null
  created_at: string
  updated_at: string
  created_by_user_id?: string | null
  updated_by_user_id?: string | null
  created_by?: UserSimple | null
  updated_by?: UserSimple | null
}

/**
 * Input for creating a vendor certification
 */
export interface VendorCertificationInput {
  certification_name: string
  certification_body?: string | null
  certificate_number?: string | null
  status?: VendorCertificationStatusType
  issue_date?: string | null
  expiry_date?: string | null
  scope?: string | null
  verification_url?: string | null
}

/**
 * Vendor status labels
 */
export const VENDOR_STATUS_LABELS: Record<VendorStatus, string> = {
  prospect: 'Prospect',
  active: 'Active',
  under_review: 'Under Review',
  approved: 'Approved',
  suspended: 'Suspended',
  offboarded: 'Offboarded'
}

/**
 * Vendor criticality labels
 */
export const VENDOR_CRITICALITY_LABELS: Record<VendorCriticality, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  critical: 'Critical'
}

/**
 * Vendor status colours
 */
export const VENDOR_STATUS_COLORS: Record<VendorStatus, string> = {
  prospect: '#6b7280',
  active: '#3b82f6',
  under_review: '#f59e0b',
  approved: '#22c55e',
  suspended: '#ef4444',
  offboarded: '#9ca3af'
}

/**
 * Vendor criticality colours
 */
export const VENDOR_CRITICALITY_COLORS: Record<VendorCriticality, string> = {
  low: '#22c55e',
  medium: '#eab308',
  high: '#f97316',
  critical: '#ef4444'
}

// ---------------------------------------------------------------------------
// Vendor AI Assessment (unified pipeline)
// ---------------------------------------------------------------------------

export type VendorRAGStatus = 'RED' | 'AMBER' | 'GREEN'
export type VendorRecommendation = 'APPROVE' | 'CONDITIONAL_APPROVAL' | 'REJECT'

/**
 * Request body for POST /organizations/{org}/vendors/{id}/assessments
 */
export interface VendorAIAssessmentTriggerRequest {
  assessment_type: VendorAIAssessmentType
  services_used: string
  data_role: 'Processor' | 'Controller' | 'Joint Controller'
  additional_context?: string
}

/**
 * 202 response from the assessment trigger endpoint
 */
export interface VendorAIAssessmentTriggerResponse {
  assessment_id: string
  job_id: string
  vendor_id: string
  status: string
}

/**
 * Polling response for GET .../assessments/{assessment_id}/status
 */
export interface VendorAssessmentStatusResponse {
  assessment_id: string
  job_id: string | null
  vendor_id: string
  status: VendorAssessmentStatusType
  started_at: string | null
  completed_at: string | null
  created_at: string | null
  error_message: string | null
}

export const VENDOR_RAG_COLORS: Record<VendorRAGStatus, string> = {
  RED: '#ef4444',
  AMBER: '#f59e0b',
  GREEN: '#22c55e',
}

export const VENDOR_RAG_LABELS: Record<VendorRAGStatus, string> = {
  RED: 'High Risk',
  AMBER: 'Medium Risk',
  GREEN: 'Low Risk',
}

export const VENDOR_RECOMMENDATION_LABELS: Record<VendorRecommendation, string> = {
  APPROVE: 'Approve',
  CONDITIONAL_APPROVAL: 'Conditional Approval',
  REJECT: 'Reject',
}

export const VENDOR_RECOMMENDATION_COLORS: Record<VendorRecommendation, string> = {
  APPROVE: '#22c55e',
  CONDITIONAL_APPROVAL: '#f59e0b',
  REJECT: '#ef4444',
}

/**
 * Map a vendor risk level (low/medium/high/critical) to a RAG status,
 * used when only the vendor-level score is available (e.g. list views).
 */
export function vendorRiskLevelToRAG(level: string | null | undefined): VendorRAGStatus | null {
  switch ((level || '').toLowerCase()) {
    case 'low': return 'GREEN'
    case 'medium': return 'AMBER'
    case 'high':
    case 'critical': return 'RED'
    default: return null
  }
}

// ---------------------------------------------------------------------------
// Vendor Action Items
// ---------------------------------------------------------------------------

export type ActionItemPriority = 'critical' | 'high' | 'medium' | 'low'
export type ActionItemStatus = 'open' | 'in_progress' | 'completed' | 'cancelled'

export interface VendorActionItem {
  id: string
  vendor_id: string
  assessment_id?: string | null
  report_id?: string | null
  title: string
  description?: string | null
  priority: ActionItemPriority
  status: ActionItemStatus
  category?: string | null
  owner_name?: string | null
  owner_user_id?: string | null
  due_date?: string | null
  completed_date?: string | null
  auto_generated: boolean
  created_at: string
  updated_at: string
}

export interface VendorActionItemInput {
  title: string
  description?: string | null
  priority?: ActionItemPriority
  status?: ActionItemStatus
  category?: string | null
  owner_name?: string | null
  owner_user_id?: string | null
  due_date?: string | null
  completed_date?: string | null
}

export const ACTION_PRIORITY_COLORS: Record<ActionItemPriority, string> = {
  critical: '#ef4444',
  high: '#f97316',
  medium: '#eab308',
  low: '#22c55e'
}

export const ACTION_STATUS_COLORS: Record<ActionItemStatus, string> = {
  open: '#3b82f6',
  in_progress: '#f59e0b',
  completed: '#22c55e',
  cancelled: '#9ca3af'
}

// ---------------------------------------------------------------------------
// Control deficiencies (PIG R8): the organisation's action items with no vendor
// ---------------------------------------------------------------------------

/** What raised a deficiency automatically; null when a person raised it. */
export type DeficiencySource =
  | 'control_at_risk'
  | 'composite_insufficient'
  | 'evidence_rejected'
  | 'capability_test'

export interface Deficiency {
  id: string
  organization_id: string
  /** Its number in the organisation, 1, 2, … (DEF-0001). */
  deficiency_number?: number | null
  /** The short id people use: "DEF-0031". */
  display_id?: string | null
  title: string
  description?: string | null
  priority: ActionItemPriority
  status: ActionItemStatus
  owner_name?: string | null
  owner_user_id?: string | null
  due_date?: string | null
  completed_date?: string | null
  scoped_control_id?: string | null
  /** The control's SCF id, kept if the control is deleted. */
  scf_id?: string | null
  domain?: string | null
  risk_code?: string | null
  auto_generated: boolean
  source?: DeficiencySource | null
  source_ref?: string | null
  retest_note?: string | null
  closed_by_user_id?: string | null
  capability_test_id?: string | null
  root_cause?: string | null
  created_at: string
  updated_at: string
}

/** Raise a deficiency against a control, a risk, or both (at least one). */
export interface DeficiencyCreate {
  title: string
  description?: string
  priority: ActionItemPriority
  owner_user_id?: string
  due_date?: string
  scf_id?: string
  risk_code?: string
  root_cause?: string
  /** Where it was raised from, e.g. `security_objective`; set only when raised from another screen. */
  source?: 'security_objective'
  /** That screen's record id, e.g. the objective's id. */
  source_ref?: string
}

/** What a deficiency is raised against does not change. Null clears a field. */
export interface DeficiencyUpdate {
  title?: string
  description?: string | null
  priority?: ActionItemPriority
  status?: ActionItemStatus
  owner_user_id?: string | null
  due_date?: string | null
  /** Required to complete; ignored when reopening. */
  retest_note?: string
  root_cause?: string | null
}

export interface DeficiencyFilters {
  status?: ActionItemStatus
  /** Open and in progress only. */
  open_only?: boolean
  scf_id?: string
  domain?: string
  risk_code?: string
}

export interface DeficiencySummary {
  open_total: number
  material_open_total: number
  /** Open deficiencies with no control: raised against a risk alone, or a capability test finding with none. */
  unlinked_open: number
  by_control: { scf_id: string; open_count: number; material: boolean }[]
  by_domain: { domain: string; open_count: number }[]
}

// ---------------------------------------------------------------------------
// Vendor Compensating Controls
// ---------------------------------------------------------------------------

export type EffectivenessRating = 'full' | 'partial' | 'minimal'

export interface VendorCompensatingControl {
  id: string
  vendor_id: string
  assessment_id?: string | null
  gap_description: string
  compensating_control: string
  effectiveness_rating: EffectivenessRating
  risk_reduction_notes?: string | null
  created_at: string
  updated_at: string
}

export interface VendorCompensatingControlInput {
  gap_description: string
  compensating_control: string
  effectiveness_rating?: EffectivenessRating
  risk_reduction_notes?: string | null
}

export const EFFECTIVENESS_COLORS: Record<EffectivenessRating, string> = {
  full: '#22c55e',
  partial: '#eab308',
  minimal: '#ef4444'
}

// ---------------------------------------------------------------------------
// Organisation compensating controls (PIG R9)
// ---------------------------------------------------------------------------

/**
 * A compensating control with no vendor, recorded against one of the
 * organisation's controls. material, risk_acceptance_state and justified are
 * where it stands now, not when it was recorded: an acceptance that lapsed or
 * was withdrawn, or a control that became material since, shows here.
 */
export interface CompensatingControl {
  id: string
  organization_id: string
  /** Null once the control's scope record is deleted. */
  scoped_control_id: string | null
  scf_id: string
  domain?: string | null
  gap_description: string
  compensating_control: string
  effectiveness_rating: EffectivenessRating
  risk_reduction_notes?: string | null
  risk_code?: string | null
  /** The risk's acceptance while it is still linked to the control; null when not accepted, unlinked or absent. */
  risk_acceptance_state?: AcceptanceState | null
  material: boolean
  /** False when the control is material and risk_code is not accepted with an approval in force. */
  justified: boolean
  created_at: string
  updated_at: string
}

/** POST …/compensating-controls. On a material control risk_code is required. */
export interface CompensatingControlCreate {
  scf_id: string
  gap_description: string
  compensating_control: string
  effectiveness_rating?: EffectivenessRating
  risk_reduction_notes?: string | null
  risk_code?: string | null
}

/** PATCH …/compensating-controls/{id}. The control never changes; null risk_code clears it. */
export type CompensatingControlUpdate = Partial<Omit<CompensatingControlCreate, 'scf_id'>>

export interface CompensatingControlFilters {
  scf_id?: string
  domain?: string
  risk_code?: string
}

// ============================================================================
// Due care (PIG R10): control validation and posture snapshots
// ============================================================================

/** Where a control's validation stands; `never` and `unknown_cadence` do not count as validated. */
export type ValidationState = 'current' | 'due_soon' | 'overdue' | 'never' | 'unknown_cadence'

/** One in-scope control's validation: the last one, and when the next is due. */
export interface ControlValidation {
  scoped_control_id: string
  scf_id: string
  /** The control's own cadence, else the catalogue's. */
  validation_cadence: string | null
  /** UTC with its offset (+00:00). Its first ten characters are the day the server dated it. */
  last_validated_at: string | null
  last_validated_by: string | null
  last_validation_note: string | null
  /** YYYY-MM-DD; null when never validated or the cadence is unknown. */
  next_validation_due: string | null
  validation_state: ValidationState
}

export interface ControlValidationList {
  /** Every in-scope control the domain and scf_id filters select, before the state filter. */
  counts: Record<ValidationState, number>
  controls: ControlValidation[]
}

export interface ControlValidationFilters {
  state?: ValidationState
  domain?: string
  scf_id?: string
}

/** What a posture snapshot counts: in-scope controls, and open deficiencies. */
export interface PostureCounts {
  in_scope: number
  /** In-scope controls by implementation status; a status with none is absent. */
  status: Record<string, number>
  basis: { mcr: number; dsr: number; none: number }
  materiality: { material: number; not_material: number }
  deficiencies: { open: number; material_open: number; overdue: number; without_due_date: number }
}

/** One month's posture, taken once and never changed. */
export interface PostureSnapshot {
  id: string
  organization_id: string
  /** The month, YYYY-MM: the form GET /posture-snapshots/{period} takes. */
  period: string
  taken_at: string
  trigger: 'scheduled' | 'manual'
  taken_by_user_id: string | null
  counts: PostureCounts
}

// ---------------------------------------------------------------------------
// Capability tests (PIG R11): exercises of what the controls say the
// organisation can do. Each finding is a deficiency linked to its test.
// ---------------------------------------------------------------------------

export type CapabilityTestType = 'incident_response' | 'continuity' | 'other'

/** passed: nothing found. The other two need at least one finding. */
export type CapabilityTestResult = 'passed' | 'passed_with_findings' | 'failed'

export interface CapabilityTest {
  id: string
  organization_id: string
  test_type: CapabilityTestType
  title: string
  /** The day it was run, YYYY-MM-DD; never in the future. */
  tested_on: string
  scenario: string
  result: CapabilityTestResult
  outcome: string
  recorded_by_user_id?: string | null
  /** Findings recorded, cancelled ones excluded. */
  finding_count: number
  open_finding_count: number
  /** The findings, as deficiencies: in a single test's response only. */
  findings?: Deficiency[] | null
  created_at: string
  updated_at: string
}

/** A finding as recorded with a test, or added to one; it becomes a deficiency. */
export interface CapabilityTestFinding {
  title: string
  description?: string
  priority: ActionItemPriority
  owner_user_id?: string
  due_date?: string
  /** A control in scope, if the finding is against one. */
  scf_id?: string
  /** A risk the organisation has assessed. */
  risk_code?: string
  root_cause?: string
}

export interface CapabilityTestCreate {
  test_type: CapabilityTestType
  title: string
  tested_on: string
  scenario: string
  result: CapabilityTestResult
  outcome: string
  findings: CapabilityTestFinding[]
}

/** A correction: the fields sent change, and any findings sent are added. None can be cleared. */
export interface CapabilityTestUpdate {
  test_type?: CapabilityTestType
  title?: string
  tested_on?: string
  scenario?: string
  result?: CapabilityTestResult
  outcome?: string
  findings?: CapabilityTestFinding[]
}

export interface CapabilityTestFilters {
  test_type?: CapabilityTestType
}

// ============================================================================
// Capability Theme Types (KSI-Aligned Posture)
// ============================================================================

export interface CapabilityThemePosture {
  monitored: number
  implemented: number
  ready_for_review: number
  in_progress: number
  not_started: number
  at_risk: number
  not_applicable: number
  deferred: number
}

/** 'Not assessed' is not a band: the axis is empty, or for the composite one of the four is (#1481). */
export type AxisBand = 'Strong' | 'Moderate' | 'Developing' | 'Not assessed'

export interface CapabilityThemeResponse {
  theme_code: string
  name: string
  description: string
  ksi_reference: string | null
  icon: string | null
  display_order: number
  total_controls: number
  scoped_controls: number
  posture: CapabilityThemePosture
  maturity_score: number | null
  // Multi-axis scoring (#549 Phase 1) — nullable for backward compat with pre-Phase-1 backends.
  implementation_coverage: number | null
  implementation_band: AxisBand | null
  maturity_band: AxisBand | null
  evidence_coverage: number | null
  evidence_coverage_band: AxisBand | null
  evidence_quality: number | null
  evidence_quality_band: AxisBand | null
  evidence_quality_warning: string | null
  composite_score: number | null
  composite_band: AxisBand | null
}

export interface CapabilityThemeListResponse {
  themes: CapabilityThemeResponse[]
}

export interface CapabilityThemeControlItem {
  scf_id: string
  control_name: string | null
  scf_domain: string | null
  selected: boolean
  implementation_status: string | null
  maturity_level: string | null
  relevance: string
}

export interface CapabilityThemeControlsResponse {
  theme_code: string
  theme_name: string
  controls: CapabilityThemeControlItem[]
  total: number
  offset: number
  limit: number
}

export interface CapabilityThemeEvidencePosture {
  theme_code: string
  controls_with_evidence: number
  total_evidence_files: number
  sufficient_count: number
  partial_count: number
  insufficient_count: number
  pending_count: number
  unassessed_count: number
  average_relevance_score: number | null
  evidence_confidence: 'strong' | 'moderate' | 'weak' | 'none' | 'not_assessed'
  /** Files a person has accepted. Absent from an API older than the count. */
  accepted_files?: number
  /** Of those, the ones accepted by the person who uploaded them. */
  accepted_by_uploader?: number
}

export interface CapabilityThemeEvidencePostureResponse {
  themes: CapabilityThemeEvidencePosture[]
}

// Audit Log Types
export interface AuditLogEntry {
  id: string
  organization_id: string
  entity_type: string
  entity_id: string
  scf_id?: string
  action: string
  field_name?: string
  old_value?: string
  new_value?: string
  changed_by_user_id: string | null
  changed_by_email?: string
  /** Human-readable name of the changed object, when the API could resolve it. */
  entity_label?: string | null
  /** Deep-link key for the changed object (risk code, evidence ID, UUID), when it still exists. */
  entity_ref?: string | null
  changed_at: string
  ip_address?: string
  action_source?: string
  request_id?: string
}

export interface AuditLogListResponse {
  entries: AuditLogEntry[]
  total: number
  offset: number
  limit: number
}

// ---------------------------------------------------------------------------
// M4 (#574) — Per-window review + Frequency Health
// ---------------------------------------------------------------------------

/**
 * Mirror of backend ``EvidenceWindowAssessmentResponse`` (Pydantic) for the
 * fields the webclient consumes in the per-window review UI. Only includes
 * the columns surfaced by the review panel — the full EWA row carries many
 * more fields handled inside the M1a/M3 read paths. Review fields are all
 * Optional to remain backward compatible with pre-M4 serialisations.
 */
export interface EvidenceWindowAssessment {
  id: string
  organization_id: string
  evidence_id: string
  window_start: string
  window_end: string
  assessment_status: string
  relevance_score: number | null
  // M4 PR 1 review fields — null until reviewed.
  review_status: string | null
  reviewed_by_user_id: string | null
  reviewed_at: string | null
  review_notes: string | null
  // M4 PR 3 context fields — surface the AI's actual assessment in the
  // review panel so reviewers have a basis for approve/reject/revise.
  // All optional with safe defaults so pre-M4 callers that destructure the
  // legacy shape continue to compile.
  // Intentionally omitted: ``cost_cents``, ``input_token_count``,
  // ``output_token_count``. Those are SaaS-internal cost metrics and must
  // not leak into customer-facing dashboards.
  status?: string
  summary?: string | null
  findings?: Array<{
    control_id?: string
    severity?: string
    gap?: string
    suggestion?: string
    [key: string]: unknown
  }>
  artifact_type_coverage?: Record<string, {
    present: boolean
    [key: string]: unknown
  }>
  expected_artifact_types?: Array<{
    type?: string
    mandatory?: boolean
    [key: string]: unknown
  }>
  source_coverage?: Record<string, number>
  file_ids?: string[]
  frequency_used?: string
  // Window parity (v2 prompt + assurance parity). All optional: a row
  // assessed before the v2 rollout carries none of them.
  /** 1 = pre-objective verdict, 2 = objective-grounded. */
  schema_version?: number
  /** The AI's advisory read of each assessment objective, with file attribution. */
  ao_findings?: import('./data/apiClient').AOFinding[]
  gap_count?: number
  cannot_assess_count?: number
  unassessable_reason?: string | null
  /** Why each file was in the window: asserted period or upload date. */
  file_membership?: Record<string, { rule?: string; [key: string]: unknown }>
  file_effective_dates?: Array<{ file_id?: string; effective_date?: string | null; [key: string]: unknown }>
  /** How many verdicts this window has received. 0 = never reached a terminal state. */
  version_number?: number
  current_version_id?: string | null
  /**
   * Human confirmation of the AI *verdict* — distinct from ``review_status``,
   * which is the organisation's acceptance of the evidence itself.
   * 'confirmed' | 'overridden' | null.
   */
  review_decision?: string | null
  review_reason?: string | null
  verdict_reviewed_by_user_id?: string | null
  verdict_reviewed_at?: string | null
}

/**
 * Mirror of backend ``EvidenceWindowAssessmentSummary`` Pydantic model.
 *
 * ``total_cost_cents`` is intentionally omitted from this client mirror —
 * it is the SaaS provider's internal cost metric and must not surface to
 * customer-facing dashboards. Keep it as a backend-only field; if you ever
 * need it for an admin/operator surface, add a separate admin type.
 */
export interface EvidenceWindowAssessmentSummary {
  total_windows_assessed: number
  sufficient_count: number
  partial_count: number
  insufficient_count: number
  insufficient_sample_count: number
  /** Windows whose objectives could not be evaluated from the files at all (v2). */
  unassessable_count?: number
  pending_count: number
  error_count: number
  average_relevance_score: number | null
}

/** Mirror of backend response for ``POST .../window-assessments/refresh-stale``. */
export interface RefreshStaleWindowAssessmentsResponse {
  queued: number
  skipped: number
  candidates: number
  cap: number
  queued_evidence_ids: string[]
  skipped_detail: Array<{ evidence_id: string; reason: string }>
}

/** Mirror of backend ``FrequencyHealthItem`` Pydantic model (PR 2). */
export interface FrequencyHealthItem {
  evidence_id: string
  declared_frequency: string | null
  suggested_frequency: string | null
  observed_cadence_days: number | null
  confidence: string
  file_count: number
  misaligned: boolean
  reason: string
}

/** Mirror of backend ``FrequencyHealthResponse`` Pydantic model (PR 2). */
export interface FrequencyHealthResponse {
  organization_id: string
  computed_at: string
  evaluation_window_days: number
  total_evidence_ids_evaluated: number
  misaligned_count: number
  low_confidence_count: number
  items: FrequencyHealthItem[]
}

/* ============================================================================
 * Teams and business functions (Issue #822, phase 1)
 *
 * Teams describe who does what in an organisation. They grant no permissions
 * whatsoever — access control remains entirely ``organization_members.role``.
 * A team is therefore safe to hand to an admin as a purely descriptive
 * structure, and nothing in the UI should gate a capability on membership.
 * ========================================================================= */

/**
 * Mirror of backend ``Function``: a platform-static business function a team
 * aligns to. Fourteen seeded rows, identical in every deployment; tenants
 * point their teams at them rather than creating their own.
 *
 * Named ``OrgFunction`` rather than ``Function`` deliberately: an interface
 * called ``Function`` would shadow the JavaScript global of that name for
 * every consumer of this module.
 */
export interface OrgFunction {
  id: string
  key: string
  name: string
  description: string | null
  display_order: number | null
  is_active: boolean
}

/**
 * Whether a person is permanent staff of an organisation or works for it under
 * a contract (#822 phase 2).
 *
 * Mirrors ``organization_members.member_type``. It lives on the MEMBERSHIP and
 * not on the user, which is the whole point: the same person can be permanent
 * staff at one organisation and an external contractor at another, so there is
 * no such thing as "is this user a contractor" — only "is this user a
 * contractor HERE". Never hang it off ``UserSimple``; that would make it a
 * property of the person and quietly wrong the first time somebody belongs to
 * two organisations.
 *
 * It is a label and grants nothing. Nothing in the UI may hide, disable or
 * otherwise gate a capability on it. Capability comes from
 * ``organization_members.role`` alone, exactly as it did before this existed.
 */
export type MemberType = 'internal' | 'external_contractor'

/**
 * One row of ``GET /organizations/{id}/members``, whole.
 *
 * The membership wrapper, not the user inside it. ``getOrgMembers`` returns
 * ``UserSimple[]`` and ``getOrgMemberships`` returns ids and roles; both are
 * projections of this and both drop ``member_type``. Anything that needs to
 * know internal-vs-contractor reads this shape, or the ``useOrgMemberTypes``
 * lookup built on it.
 */
export interface OrgMemberSummary {
  id: string
  organization_id: string
  user_id: string
  role: string
  member_type: MemberType
  joined_at?: string
  user: UserSimple | null
}

/**
 * A person's place on a team.
 *
 * ``primary`` and ``delegate`` are each capped at one per team by a partial
 * unique index, so promoting somebody into an occupied slot demotes the
 * incumbent to ``member``. The backend performs that swap atomically in the
 * single PATCH — callers must never issue two requests to emulate it.
 */
export type TeamMembershipRole = 'primary' | 'delegate' | 'member'

/** Mirror of backend ``Team``: organisation-scoped, serving one or more functions. */
export interface Team {
  id: string
  organization_id: string
  function_id: string
  function_ids?: string[]
  functions?: OrgFunction[]
  name: string
  description: string | null
  is_active: boolean
  /**
   * The caller's own role on this team (#1052). Only populated by the
   * ``mine=true`` listing; ``null`` on the unfiltered list, which is a
   * statement about the query, not about the membership.
   */
  membership_role?: TeamMembershipRole | null
}

/** Mirror of backend ``TeamMember``. ``user`` is embedded for display. */
export interface TeamMember {
  id: string
  team_id: string
  user_id: string
  membership_role: TeamMembershipRole
  user?: UserSimple | null
}

/**
 * Advisory health signals for a team. Every one of these is a warning, never
 * a block: a team with no members at all is legal — it is the state every
 * team is in the moment it is created.
 */
export interface TeamHealth {
  has_primary: boolean
  has_members: boolean
  function_is_active: boolean
  warnings: string[]
}

/** A team with its membership and health, as returned by the detail endpoint. */
export interface TeamDetail extends Team {
  members: TeamMember[]
  health: TeamHealth
}

/** Request body for creating a team. The primary function must be in function_ids. */
export interface TeamCreate {
  name: string
  description: string
  function_id: string
  function_ids?: string[]
}

/** Request body for editing or archiving a team. */
export interface TeamUpdate {
  name?: string
  description?: string
  function_id?: string
  function_ids?: string[]
  is_active?: boolean
}

/* ============================================================================
 * Team ownership of controls and evidence (Issue #822, phase 3)
 *
 * Phase 1 said who is on a team. This says which teams own a thing. Several
 * teams may own one control or one evidence item; at most one of them is
 * accountable — at most, never exactly, because an item nobody has assigned
 * yet has to stay legal, and that is the state every item starts in.
 *
 * These mirror the API's response models exactly, nesting and all. The
 * temptation is to flatten ``team.name`` up to ``team_name`` on the way in;
 * resist it, because the nesting is carrying real payload — the team's
 * function and its primary and delegate ride along so that a list of hundreds
 * of rows can render "Security Operations (Ana Ruiz)" with no follow-up
 * request. Flattening would quietly throw that away.
 *
 * Still no permissions. A team named here changes nothing about what its
 * members may do; ``organization_members.role`` remains the only input to
 * access control.
 * ========================================================================= */

/** The two kinds of thing a team can own. Mirrors the API's ``type`` param. */
export type TeamAssignableType = 'control' | 'evidence'

/** Thin function reference, as nested inside an assigned team. */
export interface FunctionSimple {
  id: string
  key: string
  name: string
  is_active: boolean
}

/**
 * The person answerable on an assigned team, embedded in the badge payload.
 *
 * Both ``primary`` and ``delegate`` are nullable on the team. A team with
 * neither is exactly what every team looks like the moment it is created, so
 * that is a normal state and never an error.
 */
export interface TeamAssignmentMember {
  user_id: string
  membership_role: TeamMembershipRole
  user?: UserSimple | null
}

/** The assigned team, with just enough to render a badge and filter on. */
export interface TeamAssignmentTeam {
  id: string
  name: string
  is_active: boolean
  function_id: string
  function?: FunctionSimple | null
  primary?: TeamAssignmentMember | null
  delegate?: TeamAssignmentMember | null
}

/**
 * One team's ownership of one control or evidence item.
 *
 * ``item_id`` is the generic name for what the underlying table calls
 * ``scoped_control_id`` or ``evidence_tracking_id`` — a database id, never an
 * SCF id or a catalogue evidence id.
 */
export interface TeamAssignment {
  id: string
  type: TeamAssignableType
  item_id: string
  team_id: string
  organization_id: string
  is_accountable: boolean
  assigned_at: string
  assigned_by_user_id?: string | null
  team?: TeamAssignmentTeam | null
}

/**
 * The batch endpoint's payload, indexed by the item that owns it.
 *
 * Items with no teams are simply absent — callers must treat a missing key as
 * "no teams", not as an error. JSON object keys are strings, so the key is the
 * item's UUID in string form.
 */
export type TeamAssignmentMap = Record<string, TeamAssignment[]>

/** The batch endpoint's envelope. The map itself is under ``assignments``. */
export interface TeamAssignmentMapResponse {
  type: TeamAssignableType
  total: number
  accountable_only: boolean
  assignments: TeamAssignmentMap
}

/**
 * Request body for the assignment upsert.
 *
 * There is no PATCH. Re-posting a team already assigned to the item updates
 * its ``is_accountable`` and returns 200 rather than 409, which is what makes
 * "promote this team to accountable" one atomic request. ``organization_id``
 * is absent on purpose: the API derives it from the path and the verified
 * membership, and a client able to name it could file one tenant's team
 * against another tenant's control.
 */
/**
 * What one batch team assignment did (#822 phase 4). Mirrors the backend's
 * TeamAssignmentBatchResponse; `notified` is the aggregate-notification count
 * that proves assigning fifty items did not page anyone fifty times.
 */
export interface TeamAssignmentBatchResult {
  type: string
  team_id: string
  created: number
  updated: number
  demoted: number
  notified: number
}

export interface TeamAssignmentCreate {
  type: TeamAssignableType
  item_id: string
  team_id: string
  is_accountable?: boolean
}

/* ============================================================================
 * Team ownership of evidence collection tasks (Issue #822, phase 4)
 *
 * A task does NOT co-own. Phase 3 gave controls and evidence a join table
 * because those are genuinely owned by several teams at once; a task is
 * atomic — one title, one due date, one status, one doer — so it carries a
 * single nullable ``owning_team_id`` and inherits when that is null.
 *
 * The tri-state is the whole feature and it must survive into the UI:
 *
 *   * ``owning_team_id === null`` — inherit from the parent evidence item.
 *     The common case, and the one that costs the user nothing. A screen that
 *     renders this as an empty box has thrown the information away: the task
 *     IS owned, by whoever owns its evidence item, and the user needs to be
 *     told who that is before deciding whether to override it.
 *   * ``owning_team_id`` set — override. The case that motivated the column:
 *     ``setup``, ``collection`` and ``review`` on one evidence item are
 *     routinely different functions.
 *
 * There is no third "unowned" value. A task whose evidence item has no
 * accountable team is still inheriting — it is inheriting nothing, which is
 * a warning about the evidence item, not a state of the task.
 * ========================================================================= */

/**
 * Where a task's owning team came from.
 *
 * ``'task'`` — the task overrides. ``'evidence'`` — the task inherits its
 * evidence item's accountable team. ``null`` — nothing owns it, because the
 * evidence item has no accountable team either, which is the state that makes
 * ownership evaporate and so is always accompanied by a warning.
 */
export type TaskOwningTeamSource = 'task' | 'evidence' | null

/**
 * Just enough of a team to name it, say what function it serves, and name the
 * person answerable on it.
 *
 * Deliberately a narrower shape than ``TeamAssignmentTeam`` because the two
 * sources of a task's team carry different amounts: the inherited team
 * arrives nested inside the parent's assignment payload with its primary and
 * delegate, while an overriding team is looked up by id. Rather than pretend
 * the second is as rich as the first, both are reduced to this and the
 * unknown fields are honestly null.
 */
export interface TaskOwningTeamSummary {
  id: string
  name: string
  is_active: boolean
  function_name: string | null
  /** Display name of the primary, or the delegate when there is no primary. */
  person_name: string | null
  /** The user behind ``person_name``, so a contractor badge can be resolved. */
  person_user_id: string | null
  /**
   * Whether anybody holds ``primary`` or ``delegate`` on this team.
   *
   * ``false`` is a permanent, legal steady state — the partial unique index
   * caps each role at one but cannot require one to exist — so it is a
   * warning and never a loading artifact. ``null`` means genuinely not known
   * yet, which is not the same claim and must not be rendered as a warning.
   */
  has_owner: boolean | null
}

/** A task's resolved ownership: which team, and whether it was inherited. */
export interface TaskTeamOwnership {
  team: TaskOwningTeamSummary | null
  source: TaskOwningTeamSource
}
