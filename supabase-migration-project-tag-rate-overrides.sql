-- Two related additions to the tags/production-rates system
-- (supabase-migration-tags-production-rates.sql), both driven by Scope
-- Settings' new "Production Rates" section:
--
-- 1. project_tag_rate_overrides lets a scope override a company-wide
--    tag's rate just for itself (e.g. "Carpet Tile" runs at a different
--    pace on this job due to site conditions) without changing the rate
--    everywhere else that tag is used. tags.rate_per_day/rate_per_man_hour
--    (Company Hub) stays the company-wide DEFAULT; a row here, when
--    present, wins for that one scope. Null columns here fall back to the
--    tag's own default rather than forcing an admin to re-enter every
--    field just to override one of them.
--
-- 2. tags.project_id lets a tag be scoped to ONE project instead of the
--    whole company — for a one-off material/rate that only matters on
--    this job and would just clutter Company Hub's shared list for every
--    other one. NULL (the default, and every existing tag) means company-
--    wide, same as before this migration. RLS is unchanged — still just an
--    org-wide SELECT, same as any other tag — this is a display-grouping
--    distinction (which list a tag shows up in), not a stricter access
--    boundary; production rates aren't sensitive the way, say, billing is.
--
-- Run this in the Supabase SQL editor.

ALTER TABLE public.tags ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES public.projects ON DELETE CASCADE;

-- The original UNIQUE (organization_id, name) would block a project-only
-- tag from ever sharing a name with a company-wide one (or another
-- project's own one-off tag) — widen it to include project_id so each
-- scope (and the company-wide NULL "scope") has its own naming space.
ALTER TABLE public.tags DROP CONSTRAINT IF EXISTS tags_organization_id_name_key;
ALTER TABLE public.tags ADD CONSTRAINT tags_organization_id_project_id_name_key UNIQUE (organization_id, project_id, name);

CREATE TABLE IF NOT EXISTS public.project_tag_rate_overrides (
  project_id        UUID REFERENCES public.projects ON DELETE CASCADE NOT NULL,
  tag_id            UUID REFERENCES public.tags ON DELETE CASCADE NOT NULL,
  rate_per_day      NUMERIC,
  rate_per_man_hour NUMERIC,
  updated_at        TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (project_id, tag_id)
);

ALTER TABLE public.project_tag_rate_overrides ENABLE ROW LEVEL SECURITY;

-- Same read access as tags themselves (tags_select_org) — anyone who can
-- see a scope's sheets can see what rate they're actually being tracked
-- against, not just admin/pm.
CREATE POLICY "project_tag_rate_overrides_select_org" ON public.project_tag_rate_overrides FOR SELECT USING (
  project_id IN (
    SELECT p.id FROM public.projects p
    JOIN public.jobs j ON j.id = p.job_id
    WHERE j.organization_id = public.my_organization_id()
  )
);

CREATE POLICY "project_tag_rate_overrides_insert_pm" ON public.project_tag_rate_overrides FOR INSERT WITH CHECK (
  (SELECT role FROM public.profiles WHERE id = auth.uid()) IN ('admin', 'pm')
  AND project_id IN (
    SELECT p.id FROM public.projects p
    JOIN public.jobs j ON j.id = p.job_id
    WHERE j.organization_id = public.my_organization_id()
  )
);

CREATE POLICY "project_tag_rate_overrides_update_pm" ON public.project_tag_rate_overrides FOR UPDATE USING (
  (SELECT role FROM public.profiles WHERE id = auth.uid()) IN ('admin', 'pm')
  AND project_id IN (
    SELECT p.id FROM public.projects p
    JOIN public.jobs j ON j.id = p.job_id
    WHERE j.organization_id = public.my_organization_id()
  )
);

CREATE POLICY "project_tag_rate_overrides_delete_pm" ON public.project_tag_rate_overrides FOR DELETE USING (
  (SELECT role FROM public.profiles WHERE id = auth.uid()) IN ('admin', 'pm')
  AND project_id IN (
    SELECT p.id FROM public.projects p
    JOIN public.jobs j ON j.id = p.job_id
    WHERE j.organization_id = public.my_organization_id()
  )
);
