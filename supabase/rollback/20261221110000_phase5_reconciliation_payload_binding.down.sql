-- Rollback for 20261221110000_phase5_reconciliation_payload_binding.sql
DROP FUNCTION IF EXISTS public.compute_reconciliation_payload_digest(uuid, uuid, integer, text, text, jsonb, jsonb);
ALTER TABLE public.brief_reconciliation_snapshots
  DROP COLUMN IF EXISTS payload_digest;

