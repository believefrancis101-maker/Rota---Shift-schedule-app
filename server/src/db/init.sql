-- Rota Database Schema
-- Multi-tenant schema with 14-day trial, fixed/extra seat tiers, clock-ins, leave, availability, and custom departments

CREATE TABLE IF NOT EXISTS teams (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    plan VARCHAR(50) NOT NULL DEFAULT 'BUSINESS', -- 'STARTER' (5 fixed), 'TEAM' (15 + $3/extra), 'BUSINESS' (40 + $2/extra)
    seats_limit INT NOT NULL DEFAULT 40,
    extra_seats INT NOT NULL DEFAULT 0,
    invite_code VARCHAR(32) UNIQUE,
    country_code VARCHAR(2), -- ISO 3166-1 alpha-2 country of operation
    country_name VARCHAR(120),
    industry VARCHAR(40),
    custom_industry VARCHAR(80),
    billing_cycle_anchor TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    trial_starts_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    trial_ends_at TIMESTAMPTZ NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '14 days'),
    subscription_status VARCHAR(50) NOT NULL DEFAULT 'TRIALING', -- 'TRIALING', 'ACTIVE', 'EXPIRED', 'GRACE_PERIOD', 'SUSPENDED'
    grace_period_end TIMESTAMPTZ,
    paystack_subscription_code VARCHAR(255),
    paystack_customer_code VARCHAR(255),
    default_target_working_days INT NOT NULL DEFAULT 5,
    default_max_working_days INT NOT NULL DEFAULT 5,
    default_weekly_hours_limit NUMERIC(5,2) NOT NULL DEFAULT 40.00,
    default_min_rest_hours NUMERIC(4,2) NOT NULL DEFAULT 11.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_teams_country_code ON teams (country_code);

CREATE TABLE IF NOT EXISTS departments (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name VARCHAR(120) NOT NULL,
    category VARCHAR(40) NOT NULL DEFAULT 'Departments',
    sort_order INT NOT NULL DEFAULT 0,
    location_label VARCHAR(150),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_departments_team ON departments (team_id);

CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) REFERENCES teams(id) ON DELETE SET NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    password_hash VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    role VARCHAR(50) NOT NULL DEFAULT 'STAFF', -- 'OWNER', 'MANAGER', 'STAFF'
    membership_status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE', -- 'PENDING', 'ACTIVE', 'REJECTED'
    mobile VARCHAR(50),
    location VARCHAR(150),
    language VARCHAR(50) DEFAULT 'English',
    gender VARCHAR(30),
    skill_area VARCHAR(150),
    date_of_birth VARCHAR(30),
    avatar_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_team_id ON users (team_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
CREATE INDEX IF NOT EXISTS idx_users_team_status ON users (team_id, membership_status);

CREATE TABLE IF NOT EXISTS team_employee_sequences (
    team_id VARCHAR(36) PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
    next_number BIGINT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS team_memberships (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    role VARCHAR(50) NOT NULL DEFAULT 'STAFF', -- 'OWNER', 'MANAGER', 'STAFF'
    membership_status VARCHAR(30) NOT NULL DEFAULT 'PENDING', -- 'PENDING', 'ACTIVE', 'REJECTED'
    assigned_branch VARCHAR(120),
    authorized_branches TEXT[],
    rota_employee_id VARCHAR(32),
    company_staff_id VARCHAR(64),
    target_working_days INT,
    max_working_days INT,
    target_weekly_hours NUMERIC(5,2),
    max_weekly_hours NUMERIC(5,2),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_user_team_membership UNIQUE(user_id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_team_memberships_user ON team_memberships (user_id, membership_status);
CREATE INDEX IF NOT EXISTS idx_team_memberships_team ON team_memberships (team_id, membership_status);

CREATE TABLE IF NOT EXISTS team_invitations (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    email VARCHAR(255),
    full_name VARCHAR(255),
    skill_area VARCHAR(150),
    mobile VARCHAR(50),
    invite_code VARCHAR(64) NOT NULL,
    role VARCHAR(50) NOT NULL DEFAULT 'STAFF',
    assigned_branch VARCHAR(120),
    authorized_branches TEXT[],
    company_staff_id VARCHAR(64),
    token_hash VARCHAR(255) NOT NULL UNIQUE,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    invited_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_invitations_team ON team_invitations (team_id, status);

CREATE TABLE IF NOT EXISTS refresh_tokens (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_id VARCHAR(36) NOT NULL,
    token_hash VARCHAR(255) NOT NULL UNIQUE,
    is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens (family_id);

CREATE TABLE IF NOT EXISTS magic_links (
    id VARCHAR(36) PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    token_hash VARCHAR(255) NOT NULL UNIQUE,
    otp_hash VARCHAR(255) NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    is_used BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_magic_links_email ON magic_links (email, created_at DESC);

CREATE TABLE IF NOT EXISTS shifts (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    invited_email VARCHAR(255),
    role_required VARCHAR(100) NOT NULL,
    department VARCHAR(100) NOT NULL DEFAULT 'General',
    branch VARCHAR(120),
    location VARCHAR(150),
    rotation_pattern VARCHAR(100) NOT NULL DEFAULT '4-On 4-Off Rotation',
    notes TEXT,
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'PUBLISHED',
    needs_coverage BOOLEAN NOT NULL DEFAULT FALSE,
    conflict_flag BOOLEAN NOT NULL DEFAULT FALSE,
    conflict_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_shifts_team_start ON shifts (team_id, start_time);
CREATE INDEX IF NOT EXISTS idx_shifts_user_start ON shifts (user_id, start_time);

CREATE TABLE IF NOT EXISTS time_entries (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    shift_id VARCHAR(36) REFERENCES shifts(id) ON DELETE SET NULL,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    clock_in_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    break_start_at TIMESTAMPTZ,
    break_minutes INT NOT NULL DEFAULT 0,
    clock_out_at TIMESTAMPTZ,
    status VARCHAR(30) NOT NULL DEFAULT 'CLOCKED_IN', -- 'CLOCKED_IN', 'ON_BREAK', 'CLOCKED_OUT'
    is_approved BOOLEAN NOT NULL DEFAULT FALSE,
    approved_by VARCHAR(36) REFERENCES users(id),
    location_note VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_time_entries_team ON time_entries (team_id, clock_in_at DESC);

CREATE TABLE IF NOT EXISTS staff_availability (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    day_of_week INT NOT NULL, -- 0=Mon..6=Sun
    is_available BOOLEAN NOT NULL DEFAULT TRUE,
    preferred_window VARCHAR(20) NOT NULL DEFAULT 'ALL', -- 'ALL', 'MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'CUSTOM'
    start_time VARCHAR(5),
    end_time VARCHAR(5),
    effective_from DATE,
    effective_to DATE,
    source_request_id VARCHAR(36),
    approved_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_team_user_day_avail UNIQUE(team_id, user_id, day_of_week)
);

CREATE TABLE IF NOT EXISTS staff_availability_history (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    effective_from DATE,
    effective_to DATE,
    snapshot JSONB NOT NULL,
    source_request_id VARCHAR(36),
    approved_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS availability_change_requests (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    membership_id VARCHAR(36) REFERENCES team_memberships(id) ON DELETE SET NULL,
    effective_from DATE NOT NULL,
    effective_to DATE,
    requested_days JSONB NOT NULL,
    previous_snapshot JSONB,
    reason TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    manager_comment TEXT,
    clarification_prompt TEXT,
    reviewed_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    decision_at TIMESTAMPTZ,
    idempotency_key VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS time_off_requests (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    membership_id VARCHAR(36) REFERENCES team_memberships(id) ON DELETE SET NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    is_partial_day BOOLEAN NOT NULL DEFAULT FALSE,
    start_time VARCHAR(5),
    end_time VARCHAR(5),
    leave_type VARCHAR(30) NOT NULL DEFAULT 'ANNUAL', -- 'ANNUAL', 'SICK', 'UNPAID'
    reason TEXT,
    explanation TEXT,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING', -- 'PENDING', 'APPROVED', 'REJECTED', 'CLARIFICATION_REQUESTED', 'WITHDRAWN', 'CANCELLED'
    manager_comment TEXT,
    clarification_prompt TEXT,
    reviewed_by VARCHAR(36) REFERENCES users(id),
    decision_at TIMESTAMPTZ,
    withdrawn_at TIMESTAMPTZ,
    cancellation_status VARCHAR(30),
    cancellation_reason TEXT,
    cancellation_reviewed_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    cancellation_decision_at TIMESTAMPTZ,
    idempotency_key VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS absence_reports (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    membership_id VARCHAR(36) REFERENCES team_memberships(id) ON DELETE SET NULL,
    shift_id VARCHAR(36) REFERENCES shifts(id) ON DELETE SET NULL,
    absence_date DATE NOT NULL,
    absence_time VARCHAR(5),
    category VARCHAR(50) NOT NULL DEFAULT 'SICKNESS',
    explanation TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'REPORTED',
    flagged_for_coverage BOOLEAN NOT NULL DEFAULT TRUE,
    acknowledged_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    acknowledged_at TIMESTAMPTZ,
    manager_notes TEXT,
    resolved_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    idempotency_key VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_time_off_team ON time_off_requests (team_id, status);

CREATE TABLE IF NOT EXISTS shift_swaps (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    shift_id VARCHAR(36) NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
    requester_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    peer_status VARCHAR(30) NOT NULL DEFAULT 'PENDING_PEER',
    auto_approved BOOLEAN NOT NULL DEFAULT FALSE,
    requires_admin BOOLEAN NOT NULL DEFAULT FALSE,
    status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
    reviewed_by VARCHAR(36) REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_swaps_team ON shift_swaps (team_id);

CREATE TABLE IF NOT EXISTS shift_disputes (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    shift_id VARCHAR(36) NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category VARCHAR(50) NOT NULL DEFAULT 'SCHEDULE_DISPUTE',
    reason TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    admin_notes TEXT,
    reviewed_by VARCHAR(36) REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_disputes_team ON shift_disputes (team_id, status);

CREATE TABLE IF NOT EXISTS activity_feed (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    actor_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    type VARCHAR(100) NOT NULL,
    details JSONB NOT NULL DEFAULT '{}',
    visibility VARCHAR(30) NOT NULL DEFAULT 'ALL',
    target_user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    idempotency_key VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_activity_feed_cursor ON activity_feed (team_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS user_settings (
    user_id VARCHAR(36) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    quiet_hours_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    quiet_hours_start VARCHAR(10) NOT NULL DEFAULT '22:00',
    quiet_hours_end VARCHAR(10) NOT NULL DEFAULT '06:00',
    timezone VARCHAR(100) NOT NULL DEFAULT 'UTC',
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    theme VARCHAR(20) NOT NULL DEFAULT 'system',
    notify_shift_changes BOOLEAN NOT NULL DEFAULT TRUE,
    notify_swap_requests BOOLEAN NOT NULL DEFAULT TRUE,
    notify_billing BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS push_tokens (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id VARCHAR(255) NOT NULL,
    push_token VARCHAR(255) NOT NULL,
    platform VARCHAR(20) NOT NULL,
    is_valid BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_user_device UNIQUE(user_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens (user_id);

CREATE TABLE IF NOT EXISTS ledger (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    amount_cents INT NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'USD',
    type VARCHAR(50) NOT NULL,
    description TEXT NOT NULL,
    reference VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ledger_team ON ledger (team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_id VARCHAR(255) PRIMARY KEY,
    provider VARCHAR(50) NOT NULL DEFAULT 'paystack',
    event_type VARCHAR(100) NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS weekly_staffing_requirements (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    week_start DATE NOT NULL,
    day_of_week INT NOT NULL,
    shift_window VARCHAR(20) NOT NULL,
    required_count INT NOT NULL DEFAULT 1,
    department VARCHAR(100) NOT NULL DEFAULT 'ALL',
    branch VARCHAR(120),
    updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_wsr_day_range CHECK (day_of_week >= 0 AND day_of_week <= 6),
    CONSTRAINT chk_wsr_req_count CHECK (required_count >= 0 AND required_count <= 500),
    CONSTRAINT uq_wsr_team_week_day_win_dept UNIQUE (team_id, week_start, day_of_week, shift_window, department)
);

CREATE INDEX IF NOT EXISTS idx_wsr_team_week ON weekly_staffing_requirements (team_id, week_start, day_of_week);
