-- Milestone 3.1: Covering indexes for composite foreign keys on reports and reviews.
CREATE INDEX IF NOT EXISTS idx_reports_project_owner ON public.reports(project_id, owner_id);
CREATE INDEX IF NOT EXISTS idx_reviews_project_owner ON public.reviews(project_id, owner_id);

