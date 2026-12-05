import type { ColumnType, Generated } from 'kysely';

export type TimestampCol = ColumnType<Date, Date | string | undefined, Date | string | undefined>;
export type NullableTimestampCol = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null | undefined
>;

export interface SchemaMigrationsTable {
  version: string;
  checksum: string;
  applied_at: Generated<Date>;
}

export interface TeamsTable {
  id: string;
  name: string;
  plan: Generated<string>;
  seats_limit: Generated<number>;
  extra_seats: Generated<number>;
  invite_code: string | null;
  country_code: string | null;
  country_name: string | null;
  industry: string | null;
  custom_industry: string | null;
  billing_cycle_anchor: Generated<Date>;
  trial_starts_at: TimestampCol;
  trial_ends_at: TimestampCol;
  subscription_status: Generated<string>;
  grace_period_end: NullableTimestampCol;
  paystack_subscription_code: string | null;
  paystack_customer_code: string | null;
  default_target_working_days: Generated<number | null>;
  default_max_working_days: Generated<number | null>;
  default_weekly_hours_limit: Generated<number | null>;
  default_min_rest_hours: Generated<number | null>;
  workplace_authz_mode: Generated<'LEGACY_BRANCH' | 'DUAL_READ_VERIFY' | 'WORKPLACE_ID'>;
  workplace_cutover_at: NullableTimestampCol;
  workplace_cutover_by: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface DepartmentsTable {
  id: string;
  team_id: string;
  name: string;
  category: Generated<string>;
  sort_order: Generated<number>;
  location_label: string | null;
  created_at: Generated<Date>;
}

export interface WorkplacesTable {
  id: string;
  team_id: string;
  name: string;
  name_normalized: string;
  status: Generated<string>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  created_by: string | null;
  updated_by: string | null;
  deactivated_at: Date | null;
  deactivated_by: string | null;
}

export interface WorkplaceDeactivationReviewsTable {
  id: string;
  team_id: string;
  workplace_id: string;
  status: Generated<string>;
  requested_by: string;
  requested_at: Generated<Date>;
  reviewed_by: string | null;
  reviewed_at: NullableTimestampCol;
  applied_at: NullableTimestampCol;
  snapshot_hash: string;
  idempotency_key: string | null;
  summary: unknown;
  decision_notes: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface WorkplaceDeactivationShiftDecisionsTable {
  id: string;
  team_id: string;
  review_id: string;
  shift_id: string;
  original_workplace_id: string;
  decision: string | null;
  target_workplace_id: string | null;
  reason: string | null;
  resulting_status: string | null;
  decided_by: string | null;
  decided_at: NullableTimestampCol;
  applied_at: NullableTimestampCol;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface UsersTable {
  id: string;
  team_id: string | null;
  email: string;
  email_verified: Generated<boolean>;
  password_hash: string;
  name: string;
  role: Generated<string>;
  membership_status: Generated<string>;
  mobile: string | null;
  location: string | null;
  language: string | null;
  gender: string | null;
  skill_area: string | null;
  date_of_birth: string | null;
  avatar_url: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface TeamEmployeeSequencesTable {
  team_id: string;
  next_number: number;
  updated_at: TimestampCol;
}

export interface TeamMembershipsTable {
  id: string;
  user_id: string;
  team_id: string;
  role: Generated<string>;
  membership_status: Generated<string>;
  assigned_branch: string | null;
  authorized_branches: string[] | null;
  rota_employee_id: Generated<string>;
  company_staff_id: string | null;
  target_working_days: number | null;
  max_working_days: number | null;
  target_weekly_hours: number | null;
  max_weekly_hours: number | null;
  manager_permissions_configured: Generated<boolean>;
  manager_permissions_configured_at: NullableTimestampCol;
  manager_permissions_configured_by: string | null;
  department: string | null;
  position: string | null;
  relationship_verified: Generated<boolean>;
  relationship_type: string | null;
  relationship_verified_at: NullableTimestampCol;
  relationship_verified_by: string | null;
  relationship_note: string | null;
  joined_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface MembershipWorkplacesTable {
  id: string;
  team_id: string;
  membership_id: string;
  workplace_id: string;
  relationship_type: string;
  status: Generated<string>;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
  created_by: string | null;
  updated_by: string | null;
}

export interface WorkplaceLegacyScanRunsTable {
  id: string;
  team_id: string;
  status: Generated<string>;
  started_at: Generated<Date>;
  completed_at: Date | null;
  started_by: string | null;
  completed_by: string | null;
  source_inventory: Generated<unknown>;
  inventory_hash: string;
  total_eligible_values: Generated<number>;
  candidate_count: Generated<number>;
  quarantine_count: Generated<number>;
  blocking_quarantine_count: Generated<number>;
  notes: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface WorkplaceLegacyMappingCandidatesTable {
  id: string;
  team_id: string;
  source_table: string;
  source_field: string;
  source_membership_id: string | null;
  source_invitation_id: string | null;
  source_shift_id: string | null;
  source_requirement_id: string | null;
  legacy_value_raw: string | null;
  legacy_value_normalized: string | null;
  source_value_index: number | null;
  source_snapshot: Generated<unknown>;
  candidate_workplace_id: string | null;
  candidate_match_type: Generated<string>;
  confidence: Generated<string>;
  ambiguity_reason_code: string | null;
  status: Generated<string>;
  is_blocking: Generated<boolean>;
  scan_run_id: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_note: string | null;
  invalidated_by: string | null;
  invalidated_at: Date | null;
  invalidation_reason: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface WorkplaceLegacyQuarantineItemsTable {
  id: string;
  team_id: string;
  candidate_id: string;
  source_table: string;
  source_field: string;
  source_membership_id: string | null;
  source_invitation_id: string | null;
  source_shift_id: string | null;
  source_requirement_id: string | null;
  legacy_value_raw: string | null;
  legacy_value_normalized: string | null;
  source_value_index: number | null;
  source_snapshot: Generated<unknown>;
  quarantine_reason_code: string;
  status: Generated<string>;
  blocks_cutover: Generated<boolean>;
  blocks_manager_authority: Generated<boolean>;
  scan_run_id: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_note: string | null;
  invalidated_by: string | null;
  invalidated_at: Date | null;
  invalidation_reason: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface WorkplaceLegacyRemediationAuditTable {
  id: string;
  team_id: string;
  candidate_id: string;
  quarantine_id: string | null;
  actor_user_id: string;
  action_type: string;
  before_snapshot: unknown | null;
  after_snapshot: unknown;
  reason: string | null;
  metadata: Generated<unknown>;
  txid: Generated<number | string>;
  created_at: Generated<Date>;
}

export interface TeamInvitationsTable {
  id: string;
  team_id: string;
  email: string | null;
  full_name: string | null;
  skill_area: string | null;
  mobile: string | null;
  invite_code: string;
  role: Generated<string>;
  assigned_branch: string | null;
  authorized_branches: string[] | null;
  company_staff_id: string | null;
  token_hash: string;
  status: Generated<string>;
  invited_by: string | null;
  requested_manager_permissions: Generated<string[]>;
  manager_permissions_configured: Generated<boolean>;
  manager_permissions_configured_at: NullableTimestampCol;
  manager_permissions_configured_by: string | null;
  expires_at: TimestampCol;
  created_at: Generated<Date>;
}

export interface InvitationPermissionGrantsTable {
  id: string;
  team_id: string;
  invitation_id: string;
  permission_id: string;
  granted_by: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface InvitationWorkplacesTable {
  id: string;
  team_id: string;
  invitation_id: string;
  workplace_id: string;
  relationship_type: 'STAFF_PRIMARY' | 'STAFF_AUTHORIZED' | 'MANAGER_SCOPE';
  status: Generated<'ACTIVE' | 'INACTIVE'>;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
  created_by: string | null;
  updated_by: string | null;
}

export interface RefreshTokensTable {
  id: string;
  user_id: string;
  family_id: string;
  token_hash: string;
  is_revoked: Generated<boolean>;
  expires_at: TimestampCol;
  created_at: Generated<Date>;
}

export interface MagicLinksTable {
  id: string;
  email: string;
  token_hash: string;
  otp_hash: string;
  attempts: Generated<number>;
  is_used: Generated<boolean>;
  expires_at: TimestampCol;
  created_at: Generated<Date>;
}

export interface ShiftsTable {
  id: string;
  team_id: string;
  user_id: string | null;
  invited_email: string | null;
  role_required: string;
  department: Generated<string>;
  branch: string | null;
  workplace_id: string | null;
  location: string | null;
  rotation_pattern: Generated<string>;
  notes: string | null;
  start_time: TimestampCol;
  end_time: TimestampCol;
  status: Generated<string>;
  needs_coverage: Generated<boolean>;
  conflict_flag: Generated<boolean>;
  conflict_reason: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface TimeEntriesTable {
  id: string;
  team_id: string;
  shift_id: string | null;
  user_id: string;
  clock_in_at: Generated<Date>;
  break_start_at: NullableTimestampCol;
  break_minutes: Generated<number>;
  clock_out_at: NullableTimestampCol;
  status: Generated<string>;
  is_approved: Generated<boolean>;
  approved_by: string | null;
  location_note: string | null;
  created_at: Generated<Date>;
}

export interface StaffAvailabilityTable {
  id: string;
  user_id: string;
  team_id: string;
  day_of_week: number;
  is_available: Generated<boolean>;
  preferred_window: Generated<string>;
  start_time: string | null;
  end_time: string | null;
  effective_from: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  effective_to: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  source_request_id: string | null;
  approved_by: string | null;
  approved_at: NullableTimestampCol;
  updated_at: TimestampCol;
}

export interface StaffAvailabilityHistoryTable {
  id: string;
  team_id: string;
  user_id: string;
  effective_from: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  effective_to: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  snapshot: Record<string, any> | any[];
  source_request_id: string | null;
  approved_by: string | null;
  approved_at: NullableTimestampCol;
  archived_at: Generated<Date>;
}

export interface AvailabilityChangeRequestsTable {
  id: string;
  team_id: string;
  user_id: string;
  membership_id: string | null;
  effective_from: ColumnType<string, string, string>;
  effective_to: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  requested_days: any[];
  previous_snapshot: any[] | null;
  reason: string;
  status: Generated<string>;
  manager_comment: string | null;
  clarification_prompt: string | null;
  reviewed_by: string | null;
  decision_at: NullableTimestampCol;
  idempotency_key: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface TimeOffRequestsTable {
  id: string;
  team_id: string;
  user_id: string;
  membership_id: string | null;
  start_date: ColumnType<string, string, string>;
  end_date: ColumnType<string, string, string>;
  is_partial_day: Generated<boolean>;
  start_time: string | null;
  end_time: string | null;
  leave_type: Generated<string>;
  reason: string | null;
  explanation: string | null;
  status: Generated<string>;
  manager_comment: string | null;
  clarification_prompt: string | null;
  reviewed_by: string | null;
  decision_at: NullableTimestampCol;
  withdrawn_at: NullableTimestampCol;
  cancellation_status: string | null;
  cancellation_reason: string | null;
  cancellation_reviewed_by: string | null;
  cancellation_decision_at: NullableTimestampCol;
  idempotency_key: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface AbsenceReportsTable {
  id: string;
  team_id: string;
  user_id: string;
  membership_id: string | null;
  shift_id: string | null;
  absence_date: ColumnType<string, string, string>;
  absence_time: string | null;
  category: Generated<string>;
  explanation: string;
  status: Generated<string>;
  flagged_for_coverage: Generated<boolean>;
  acknowledged_by: string | null;
  acknowledged_at: NullableTimestampCol;
  manager_notes: string | null;
  resolved_by: string | null;
  resolved_at: NullableTimestampCol;
  idempotency_key: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface ShiftSwapsTable {
  id: string;
  team_id: string;
  shift_id: string;
  requester_id: string;
  target_user_id: string | null;
  peer_status: Generated<string>;
  auto_approved: Generated<boolean>;
  requires_admin: Generated<boolean>;
  status: Generated<string>;
  reviewed_by: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface ShiftDisputesTable {
  id: string;
  team_id: string;
  shift_id: string;
  user_id: string;
  category: Generated<string>;
  reason: string;
  status: Generated<string>;
  admin_notes: string | null;
  reviewed_by: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface AuditEventsTable {
  id: string;
  team_id: string;
  event_type: string;
  schema_version: Generated<number>;
  occurred_at: Generated<Date>;
  recorded_at: Generated<Date>;
  visibility: Generated<'PERSONAL_AND_ADMIN' | 'PERSONAL_ONLY' | 'ADMIN_ONLY'>;
  actor_user_id: string | null;
  actor_membership_id: string | null;
  actor_role: string | null;
  subject_user_id: string | null;
  subject_membership_id: string | null;
  workplace_id: string | null;
  workplace_name: string | null;
  shift_id: string | null;
  resource_type: string | null;
  resource_id: string | null;
  outcome: Generated<'SUCCESS' | 'FAILURE' | 'DENIED' | 'PARTIAL' | 'INFO'>;
  reason_code: string | null;
  reason_text: string | null;
  before_json: Record<string, any> | null;
  after_json: Record<string, any> | null;
  metadata_json: Generated<Record<string, any>>;
  correlation_id: string | null;
  request_id: string | null;
  idempotency_key: string | null;
  corrects_event_id: string | null;
}

export interface AuditExportJobsTable {
  id: string;
  team_id: string;
  requested_by_user_id: string;
  requested_by_membership_id: string | null;
  requested_by_role: string;
  export_scope: 'ADMIN_AUDIT' | 'MEMBER_HISTORY';
  target_user_id: string | null;
  format: 'CSV' | 'PDF';
  status: Generated<'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'EXPIRED'>;
  filters_json: Generated<Record<string, any>>;
  authorized_branches: string[] | null;
  is_org_wide: Generated<boolean>;
  correlation_id: string | null;
  request_id: string | null;
  idempotency_key: string | null;
  attempts: Generated<number>;
  max_attempts: Generated<number>;
  next_attempt_at: Generated<Date>;
  locked_at: Date | null;
  locked_by: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  failed_at: Date | null;
  expires_at: Date | null;
  purged_at: Date | null;
  row_count: number | null;
  file_name: string | null;
  content_type: string | null;
  file_size_bytes: number | null;
  file_sha256: string | null;
  storage_path: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface AuditExportDispatchQueueTable {
  id: string;
  job_id: string;
  team_id: string;
  status: Generated<'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'EXPIRED'>;
  attempts: Generated<number>;
  max_attempts: Generated<number>;
  next_attempt_at: Generated<Date>;
  locked_at: Date | null;
  locked_by: string | null;
  expires_at: Date | null;
  purged_at: Date | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface ActivityFeedTable {
  id: string;
  team_id: string;
  actor_id: string | null;
  type: string;
  details: Generated<Record<string, any>>;
  visibility: Generated<string>;
  target_user_id: string | null;
  idempotency_key: string | null;
  created_at: Generated<Date>;
}

export interface UserSettingsTable {
  user_id: string;
  quiet_hours_enabled: Generated<boolean>;
  quiet_hours_start: Generated<string>;
  quiet_hours_end: Generated<string>;
  timezone: Generated<string>;
  language: Generated<string>;
  theme: Generated<string>;
  notify_shift_changes: Generated<boolean>;
  notify_swap_requests: Generated<boolean>;
  notify_billing: Generated<boolean>;
  updated_at: TimestampCol;
}

export interface PushTokensTable {
  id: string;
  user_id: string;
  device_id: string;
  push_token: string;
  platform: string;
  is_valid: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface LedgerTable {
  id: string;
  team_id: string;
  amount_cents: number;
  currency: Generated<string>;
  type: string;
  description: string;
  reference: string;
  created_at: Generated<Date>;
}

export interface ProcessedWebhooksTable {
  event_id: string;
  provider: Generated<string>;
  event_type: string;
  processed_at: Generated<Date>;
}

export interface WeeklyStaffingRequirementsTable {
  id: string;
  team_id: string;
  week_start: ColumnType<string, string, string>;
  day_of_week: number;
  shift_window: string;
  required_count: Generated<number>;
  department: Generated<string>;
  branch: string | null;
  workplace_id: string | null;
  updated_by: string | null;
  created_at: Generated<Date>;
  updated_at: TimestampCol;
}

export interface RotaDatabase {
  schema_migrations: SchemaMigrationsTable;
  teams: TeamsTable;
  team_employee_sequences: TeamEmployeeSequencesTable;
  departments: DepartmentsTable;
  workplaces: WorkplacesTable;
  workplace_deactivation_reviews: WorkplaceDeactivationReviewsTable;
  workplace_deactivation_shift_decisions: WorkplaceDeactivationShiftDecisionsTable;
  users: UsersTable;
  team_memberships: TeamMembershipsTable;
  membership_workplaces: MembershipWorkplacesTable;
  workplace_legacy_scan_runs: WorkplaceLegacyScanRunsTable;
  workplace_legacy_mapping_candidates: WorkplaceLegacyMappingCandidatesTable;
  workplace_legacy_quarantine_items: WorkplaceLegacyQuarantineItemsTable;
  workplace_legacy_remediation_audit: WorkplaceLegacyRemediationAuditTable;
  team_invitations: TeamInvitationsTable;
  invitation_permission_grants: InvitationPermissionGrantsTable;
  invitation_workplaces: InvitationWorkplacesTable;
  refresh_tokens: RefreshTokensTable;
  magic_links: MagicLinksTable;
  shifts: ShiftsTable;
  time_entries: TimeEntriesTable;
  staff_availability: StaffAvailabilityTable;
  staff_availability_history: StaffAvailabilityHistoryTable;
  availability_change_requests: AvailabilityChangeRequestsTable;
  time_off_requests: TimeOffRequestsTable;
  absence_reports: AbsenceReportsTable;
  shift_swaps: ShiftSwapsTable;
  shift_disputes: ShiftDisputesTable;
  audit_events: AuditEventsTable;
  audit_export_jobs: AuditExportJobsTable;
  audit_export_dispatch_queue: AuditExportDispatchQueueTable;
  activity_feed: ActivityFeedTable;
  user_settings: UserSettingsTable;
  push_tokens: PushTokensTable;
  ledger: LedgerTable;
  processed_webhooks: ProcessedWebhooksTable;
  weekly_staffing_requirements: WeeklyStaffingRequirementsTable;
}
