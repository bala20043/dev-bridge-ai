-- Milestone 4.3: Action-specific approvals (bound to user, project, task, attempt, action, digest),
-- single-use consumption, atomic project/task cancellation, and stale lease recovery.

CREATE TABLE IF NOT EXISTS public.approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number >= 0),
  action_type text NOT NULL CHECK (
    action_type IN ('destructive_command', 'schema_migration', 'external_network', 'file_delete', 'dependency_install')
  ),
  action_digest text NOT NULL,
  operation_label text NOT NULL,
  reason text NOT NULL DEFAULT '',
  affected_resource text NOT NULL DEFAULT '',
  risk_level text NOT NULL DEFAULT 'Medium' CHECK (risk_level IN ('Low', 'Medium', 'High', 'Critical')),
  status text NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED')
  ),
  decision_note text,
  decided_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes'),
  consumed_at timestamptz,
  consumed_by_execution_id text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, owner_id) REFERENCES public.projects(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, project_id) REFERENCES public.tasks(id, project_id) ON DELETE CASCADE,
  UNIQUE (project_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_approval_requests_owner_status
  ON public.approval_requests(owner_id, project_id, status);
CREATE INDEX IF NOT EXISTS idx_approval_requests_task_id
  ON public.approval_requests(task_id, project_id);

REVOKE ALL ON public.approval_requests FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON public.approval_requests TO authenticated;
ALTER TABLE public.approval_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "approval_requests_select_own_or_admin" ON public.approval_requests;
CREATE POLICY "approval_requests_select_own_or_admin"
  ON public.approval_requests FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR private.is_admin());

DROP POLICY IF EXISTS "approval_requests_insert_own_pending" ON public.approval_requests;
CREATE POLICY "approval_requests_insert_own_pending"
  ON public.approval_requests FOR INSERT TO authenticated
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND status = 'PENDING'
    AND consumed_at IS NULL
    AND consumed_by_execution_id IS NULL
  );

DROP POLICY IF EXISTS "approval_requests_update_own" ON public.approval_requests;
CREATE POLICY "approval_requests_update_own"
  ON public.approval_requests FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE OR REPLACE FUNCTION private.enforce_approval_request_guards()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_allowed boolean := false;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.attempt_number IS DISTINCT FROM OLD.attempt_number
     OR NEW.action_type IS DISTINCT FROM OLD.action_type
     OR NEW.action_digest IS DISTINCT FROM OLD.action_digest THEN
    RAISE EXCEPTION 'APPROVAL_BINDING_IMMUTABLE';
  END IF;

  IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
    RAISE EXCEPTION 'APPROVAL_ALREADY_CONSUMED';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_allowed := CASE OLD.status
      WHEN 'PENDING' THEN NEW.status IN ('APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED')
      WHEN 'APPROVED' THEN (OLD.consumed_at IS NULL AND NEW.status IN ('EXPIRED', 'CANCELLED'))
      ELSE false
    END;
    IF NOT v_allowed THEN
      RAISE EXCEPTION 'INVALID_APPROVAL_TRANSITION: % -> %', OLD.status, NEW.status;
    END IF;
    IF NEW.status = 'APPROVED' AND NEW.expires_at <= now() THEN
      RAISE EXCEPTION 'APPROVAL_EXPIRED';
    END IF;
    IF NEW.status IN ('APPROVED', 'REJECTED') THEN
      NEW.decided_at := COALESCE(NEW.decided_at, now());
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_approval_request_guards() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_enforce_approval_request_guards ON public.approval_requests;
CREATE TRIGGER trg_enforce_approval_request_guards
  BEFORE UPDATE ON public.approval_requests
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_approval_request_guards();

-- Single-use atomic approval consumption (prevents replay & binding mismatch)
CREATE OR REPLACE FUNCTION public.consume_action_approval(
  p_approval_id uuid,
  p_project_id uuid,
  p_task_id uuid,
  p_attempt_number integer,
  p_action_type text,
  p_action_digest text,
  p_execution_id text
)
RETURNS public.approval_requests
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_row public.approval_requests;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF trim(COALESCE(p_execution_id, '')) = '' THEN
    RAISE EXCEPTION 'EXECUTION_ID_REQUIRED';
  END IF;

  UPDATE public.approval_requests
  SET consumed_at = now(),
      consumed_by_execution_id = trim(p_execution_id)
  WHERE id = p_approval_id
    AND owner_id = v_uid
    AND project_id = p_project_id
    AND task_id = p_task_id
    AND attempt_number = p_attempt_number
    AND action_type = p_action_type
    AND action_digest = p_action_digest
    AND status = 'APPROVED'
    AND consumed_at IS NULL
    AND expires_at > now()
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'APPROVAL_NOT_FOUND_OR_REPLAYED_OR_MISMATCH';
  END IF;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_action_approval(uuid, uuid, uuid, integer, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consume_action_approval(uuid, uuid, uuid, integer, text, text, text) TO authenticated;

-- Idempotent project & task cancellation
CREATE OR REPLACE FUNCTION public.cancel_project_safe(
  p_project_id uuid,
  p_reason text DEFAULT 'Cancelled by user'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_proj public.projects;
  v_tasks_cancelled integer := 0;
  v_approvals_cancelled integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  SELECT * INTO v_proj
  FROM public.projects
  WHERE id = p_project_id AND owner_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND';
  END IF;

  IF v_proj.status NOT IN ('CANCELLED', 'COMPLETED', 'ARCHIVED') THEN
    UPDATE public.projects
    SET status = 'CANCELLED'
    WHERE id = p_project_id AND owner_id = v_uid
    RETURNING * INTO v_proj;
  END IF;

  UPDATE public.tasks
  SET status = 'CANCELLED',
      claim_owner = NULL,
      claim_session_id = NULL,
      claim_expiry = NULL
  WHERE project_id = p_project_id
    AND owner_id = v_uid
    AND status IN ('CREATED', 'READY', 'CLAIMED', 'IN_PROGRESS', 'TESTING', 'WAITING_FOR_REVIEW', 'BLOCKED', 'FAILED');
  GET DIAGNOSTICS v_tasks_cancelled = ROW_COUNT;

  UPDATE public.approval_requests
  SET status = 'CANCELLED'
  WHERE project_id = p_project_id
    AND owner_id = v_uid
    AND status = 'PENDING';
  GET DIAGNOSTICS v_approvals_cancelled = ROW_COUNT;

  INSERT INTO public.communication_events (project_id, owner_id, event_type, actor_role, summary, metadata)
  VALUES (
    p_project_id,
    v_uid,
    'PROJECT_CANCELLED',
    'system',
    COALESCE(NULLIF(trim(p_reason), ''), 'Cancelled by user'),
    jsonb_build_object('tasksCancelled', v_tasks_cancelled, 'approvalsCancelled', v_approvals_cancelled)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'projectId', p_project_id,
    'status', v_proj.status,
    'tasksCancelled', v_tasks_cancelled,
    'approvalsCancelled', v_approvals_cancelled
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_project_safe(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_project_safe(uuid, text) TO authenticated;

-- Stale lease recovery (moves overdue claimed/in-progress/testing tasks safely to BLOCKED)
CREATE OR REPLACE FUNCTION public.recover_stale_task_leases(
  p_project_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_recovered integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  UPDATE public.tasks
  SET status = 'BLOCKED',
      claim_owner = NULL,
      claim_session_id = NULL,
      claim_expiry = NULL
  WHERE owner_id = v_uid
    AND (p_project_id IS NULL OR project_id = p_project_id)
    AND status IN ('CLAIMED', 'IN_PROGRESS', 'TESTING')
    AND claim_expiry IS NOT NULL
    AND claim_expiry <= now();

  GET DIAGNOSTICS v_recovered = ROW_COUNT;
  RETURN v_recovered;
END;
$$;

REVOKE ALL ON FUNCTION public.recover_stale_task_leases(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recover_stale_task_leases(uuid) TO authenticated;

