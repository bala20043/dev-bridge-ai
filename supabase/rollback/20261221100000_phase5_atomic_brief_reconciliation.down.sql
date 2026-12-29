-- Rollback for 20261221100000_phase5_atomic_brief_reconciliation.sql
DROP FUNCTION IF EXISTS public.rollback_brief_reconciliation_tx(uuid, uuid);
DROP FUNCTION IF EXISTS public.apply_brief_reconciliation_tx(uuid, integer, text, jsonb, text, jsonb);
DROP TABLE IF EXISTS public.brief_reconciliation_snapshots;

