-- Reporting review data is only accessed by trusted server routes.
-- RLS remains enabled; browser roles receive no direct table privileges.

revoke all on table public.report_drafts from anon, authenticated;
revoke all on table public.report_findings from anon, authenticated;
revoke all on table public.report_draft_versions from anon, authenticated;

grant select, insert, update, delete on table public.report_drafts to service_role;
grant select, insert, update, delete on table public.report_findings to service_role;
grant select, insert, update, delete on table public.report_draft_versions to service_role;
