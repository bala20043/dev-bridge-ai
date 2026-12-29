-- Milestone 3.1: Core Phase 3 schema (profiles, subscriptions, token_wallets, token_ledger,
-- upi_payments, projects, plans, tasks, reports, reviews, communication_events)
-- with cross-project & cross-owner foreign keys and indexes.

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
REVOKE ALL ON SCHEMA private FROM anon, authenticated;
GRANT USAGE ON SCHEMA private TO authenticated;

CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text,
  display_name text,
  avatar_url text,
  role text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.subscriptions (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  plan_tier text NOT NULL DEFAULT 'free' CHECK (plan_tier IN ('free', 'premium')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'pending')),
  price_inr integer NOT NULL DEFAULT 0 CHECK (price_inr >= 0),
  monthly_token_limit bigint NOT NULL DEFAULT 100000 CHECK (monthly_token_limit >= 0),
  project_limit integer NOT NULL DEFAULT 1 CHECK (project_limit >= 1),
  active_sessions_limit integer NOT NULL DEFAULT 1 CHECK (active_sessions_limit >= 1),
  free_projects_created integer NOT NULL DEFAULT 0 CHECK (free_projects_created >= 0),
  period_start timestamptz NOT NULL DEFAULT now(),
  period_end timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.token_wallets (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  balance bigint NOT NULL DEFAULT 100000 CHECK (balance >= 0),
  lifetime_granted bigint NOT NULL DEFAULT 100000 CHECK (lifetime_granted >= 0),
  lifetime_consumed bigint NOT NULL DEFAULT 0 CHECK (lifetime_consumed >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_key text NOT NULL UNIQUE,
  owner_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  requirements jsonb NOT NULL DEFAULT '[]'::jsonb,
  approved_workspace_ref text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, owner_id)
);

CREATE TABLE IF NOT EXISTS public.plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_key text NOT NULL,
  project_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  title text NOT NULL,
  summary text NOT NULL,
  steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  acceptance_criteria jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by_role text NOT NULL DEFAULT 'chatgpt' CHECK (created_by_role = 'chatgpt'),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, owner_id) REFERENCES public.projects(id, owner_id) ON DELETE CASCADE,
  UNIQUE (id, project_id),
  UNIQUE (project_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_key text NOT NULL,
  project_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  plan_id uuid,
  title text NOT NULL,
  instructions text NOT NULL,
  acceptance_criteria jsonb NOT NULL DEFAULT '[]'::jsonb,
  assigned_role text NOT NULL DEFAULT 'antigravity' CHECK (assigned_role = 'antigravity'),
  created_by_role text NOT NULL DEFAULT 'chatgpt' CHECK (created_by_role = 'chatgpt'),
  status text NOT NULL DEFAULT 'CREATED' CHECK (
    status IN (
      'CREATED',
      'READY',
      'CLAIMED',
      'IN_PROGRESS',
      'TESTING',
      'WAITING_FOR_REVIEW',
      'COMPLETED',
      'FAILED',
      'BLOCKED',
      'CANCELLED'
    )
  ),
  priority text NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  requires_review boolean NOT NULL DEFAULT true,
  attempt_number integer NOT NULL DEFAULT 0 CHECK (attempt_number >= 0),
  claim_owner text CHECK (claim_owner IS NULL OR claim_owner = 'antigravity'),
  claim_session_id text,
  claim_expiry timestamptz,
  idempotency_key text NOT NULL,
  status_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, owner_id) REFERENCES public.projects(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (plan_id, project_id) REFERENCES public.plans(id, project_id) ON DELETE SET NULL,
  UNIQUE (id, project_id),
  UNIQUE (project_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_key text NOT NULL,
  project_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  submitted_by_role text NOT NULL DEFAULT 'antigravity' CHECK (submitted_by_role = 'antigravity'),
  idempotency_key text NOT NULL,
  implementation_summary text NOT NULL,
  modified_files jsonb NOT NULL DEFAULT '[]'::jsonb,
  commands_executed jsonb NOT NULL DEFAULT '[]'::jsonb,
  test_results text NOT NULL DEFAULT '',
  passed_tests integer NOT NULL DEFAULT 0 CHECK (passed_tests >= 0),
  failed_tests integer NOT NULL DEFAULT 0 CHECK (failed_tests >= 0),
  known_issues jsonb NOT NULL DEFAULT '[]'::jsonb,
  completion_status text NOT NULL CHECK (completion_status IN ('READY_FOR_REVIEW', 'BLOCKED', 'FAILED')),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, owner_id) REFERENCES public.projects(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, project_id) REFERENCES public.tasks(id, project_id) ON DELETE CASCADE,
  UNIQUE (id, task_id, project_id),
  UNIQUE (project_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_key text NOT NULL,
  project_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  task_id uuid NOT NULL,
  report_id uuid NOT NULL,
  reviewed_by_role text NOT NULL DEFAULT 'chatgpt' CHECK (reviewed_by_role = 'chatgpt'),
  idempotency_key text NOT NULL,
  review_summary text NOT NULL,
  identified_problems jsonb NOT NULL DEFAULT '[]'::jsonb,
  requested_corrections jsonb NOT NULL DEFAULT '[]'::jsonb,
  review_decision text NOT NULL CHECK (review_decision IN ('ACCEPTED', 'CHANGES_REQUIRED', 'REJECTED')),
  review_timestamp timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, owner_id) REFERENCES public.projects(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (report_id, task_id, project_id) REFERENCES public.reports(id, task_id, project_id) ON DELETE CASCADE,
  UNIQUE (project_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.communication_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  task_id uuid,
  event_type text NOT NULL,
  actor_role text NOT NULL CHECK (actor_role IN ('chatgpt', 'antigravity', 'system')),
  summary text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, owner_id) REFERENCES public.projects(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, project_id) REFERENCES public.tasks(id, project_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS public.upi_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  utr_reference text NOT NULL UNIQUE,
  amount_inr integer NOT NULL CHECK (amount_inr > 0),
  tokens_requested bigint NOT NULL CHECK (tokens_requested > 0),
  proof_storage_path text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.token_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  project_id uuid REFERENCES public.projects(id) ON DELETE SET NULL,
  task_id uuid REFERENCES public.tasks(id) ON DELETE SET NULL,
  source text NOT NULL CHECK (
    source IN ('signup_grant', 'upi_topup', 'codex_exec', 'antigravity_run', 'admin_adjustment')
  ),
  delta_tokens bigint NOT NULL,
  input_tokens integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cached_input_tokens integer NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0),
  output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Indexes for RLS predicates and foreign-key lookups
CREATE INDEX IF NOT EXISTS idx_projects_owner_id ON public.projects(owner_id);
CREATE INDEX IF NOT EXISTS idx_plans_project_owner ON public.plans(project_id, owner_id);
CREATE INDEX IF NOT EXISTS idx_tasks_project_owner_status ON public.tasks(project_id, owner_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_plan_id ON public.tasks(plan_id, project_id);
CREATE INDEX IF NOT EXISTS idx_reports_task_project ON public.reports(task_id, project_id);
CREATE INDEX IF NOT EXISTS idx_reports_owner_id ON public.reports(owner_id);
CREATE INDEX IF NOT EXISTS idx_reviews_report_task_project ON public.reviews(report_id, task_id, project_id);
CREATE INDEX IF NOT EXISTS idx_reviews_owner_id ON public.reviews(owner_id);
CREATE INDEX IF NOT EXISTS idx_comm_events_project_owner ON public.communication_events(project_id, owner_id);
CREATE INDEX IF NOT EXISTS idx_comm_events_task_project ON public.communication_events(task_id, project_id);
CREATE INDEX IF NOT EXISTS idx_upi_payments_user_status ON public.upi_payments(user_id, status);
CREATE INDEX IF NOT EXISTS idx_upi_payments_reviewed_by ON public.upi_payments(reviewed_by);
CREATE INDEX IF NOT EXISTS idx_token_ledger_user_created ON public.token_ledger(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_token_ledger_project_id ON public.token_ledger(project_id);
CREATE INDEX IF NOT EXISTS idx_token_ledger_task_id ON public.token_ledger(task_id);

