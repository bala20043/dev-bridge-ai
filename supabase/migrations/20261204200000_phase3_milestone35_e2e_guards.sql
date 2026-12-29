-- Milestone 3.5: Enforce review acceptance before COMPLETED when requires_review = true
CREATE OR REPLACE FUNCTION private.enforce_task_state_and_ownership()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_allowed boolean := false;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'TASK_OWNERSHIP_IMMUTABLE';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_allowed := CASE OLD.status
      WHEN 'CREATED' THEN NEW.status IN ('READY', 'CANCELLED')
      WHEN 'READY' THEN NEW.status IN ('CLAIMED', 'BLOCKED', 'CANCELLED')
      WHEN 'CLAIMED' THEN NEW.status IN ('IN_PROGRESS', 'BLOCKED', 'FAILED', 'CANCELLED')
      WHEN 'IN_PROGRESS' THEN NEW.status IN ('TESTING', 'BLOCKED', 'FAILED', 'CANCELLED')
      WHEN 'TESTING' THEN NEW.status IN ('WAITING_FOR_REVIEW', 'BLOCKED', 'FAILED', 'CANCELLED')
      WHEN 'WAITING_FOR_REVIEW' THEN NEW.status IN ('COMPLETED', 'READY', 'BLOCKED', 'FAILED')
      WHEN 'COMPLETED' THEN false
      WHEN 'FAILED' THEN NEW.status IN ('READY', 'CANCELLED')
      WHEN 'BLOCKED' THEN NEW.status IN ('READY', 'CANCELLED')
      WHEN 'CANCELLED' THEN false
      ELSE false
    END;

    IF NOT v_allowed THEN
      RAISE EXCEPTION 'INVALID_STATE_TRANSITION: % -> %', OLD.status, NEW.status;
    END IF;

    IF NEW.status = 'COMPLETED' AND COALESCE(OLD.requires_review, true) THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.reviews r
        WHERE r.task_id = OLD.id
          AND r.project_id = OLD.project_id
          AND r.review_decision = 'ACCEPTED'
      ) THEN
        RAISE EXCEPTION 'REVIEW_ACCEPTANCE_REQUIRED';
      END IF;
    END IF;
  END IF;

  NEW.version = OLD.version + 1;
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

