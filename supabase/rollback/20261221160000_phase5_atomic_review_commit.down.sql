-- Rollback for 20261221160000_phase5_atomic_review_commit.sql
DROP FUNCTION IF EXISTS public.commit_task_review_tx(
  uuid, uuid, uuid, integer, text, integer, integer, text, text, text, text, text, jsonb, text, text, text, integer, integer, integer
);

