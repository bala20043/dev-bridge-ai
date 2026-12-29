CREATE INDEX IF NOT EXISTS idx_approval_requests_project_owner
  ON public.approval_requests(project_id, owner_id);

