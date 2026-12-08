begin;

-- Report review state remains isolated from imported facts and calculated
-- reporting views. Versions provide an audit trail and optimistic locking;
-- neither table is reachable by browser database credentials.
alter table report_drafts
  add column if not exists version integer not null default 1 check (version > 0),
  add column if not exists approved_by uuid references auth.users (id) on delete set null,
  add column if not exists approved_at timestamptz;

create table if not exists report_draft_versions (
  id uuid primary key default gen_random_uuid(),
  draft_id uuid not null references report_drafts (id) on delete cascade,
  version integer not null check (version > 0),
  status text not null check (status in ('draft', 'review', 'approved')),
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  saved_by uuid references auth.users (id) on delete set null,
  saved_at timestamptz not null default now(),
  unique (draft_id, version)
);

create index if not exists idx_report_draft_versions_draft
  on report_draft_versions (draft_id, version desc);

alter table report_draft_versions enable row level security;
revoke all on table report_draft_versions from public, anon, authenticated;

create or replace function save_report_draft(
  p_client_id text,
  p_report_month date,
  p_metric_key text,
  p_metric_label text,
  p_metric_fmt text,
  p_filter_signature text,
  p_filters jsonb,
  p_status text,
  p_actor uuid,
  p_findings jsonb,
  p_expected_version integer
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_draft_id uuid;
  v_current_status text;
  v_current_version integer;
  v_next_version integer;
  v_selected integer;
  v_incomplete integer;
begin
  -- Client existence is owned by the journey configuration. Reading the
  -- indexed source table avoids materialising v_clients (including its round
  -- aggregate) merely to validate one report save under production load.
  if not exists (select 1 from client_journey_config where client_id = p_client_id) then
    raise exception 'report_client_missing';
  end if;

  if p_status not in ('draft', 'review', 'approved') then
    raise exception 'report_transition_invalid';
  end if;

  select id, status, version
    into v_draft_id, v_current_status, v_current_version
  from report_drafts
  where client_id = p_client_id
    and report_month = p_report_month
    and metric_key = p_metric_key
    and filter_signature = p_filter_signature
  for update;

  if v_draft_id is null then
    if p_expected_version is not null then raise exception 'report_version_conflict'; end if;
    if p_status = 'approved' then raise exception 'report_transition_invalid'; end if;
    v_next_version := 1;
  else
    if p_expected_version is null or p_expected_version <> v_current_version then
      raise exception 'report_version_conflict';
    end if;
    if not (
      (v_current_status = 'draft' and p_status in ('draft', 'review')) or
      (v_current_status = 'review' and p_status in ('draft', 'review', 'approved')) or
      (v_current_status = 'approved' and p_status = 'draft')
    ) then
      raise exception 'report_transition_invalid';
    end if;
    v_next_version := v_current_version + 1;
  end if;

  if p_status = 'approved' then
    select count(*), count(*) filter (
      where coalesce(item->>'context', '') = '' or coalesce(item->>'recommendation', '') = ''
    ) into v_selected, v_incomplete
    from jsonb_array_elements(coalesce(p_findings, '[]'::jsonb)) item
    where item->>'status' = 'selected';
    if v_selected = 0 or v_incomplete > 0 then raise exception 'report_approval_incomplete'; end if;
  end if;

  if v_draft_id is null then
    insert into report_drafts (
      client_id, report_month, metric_key, metric_label, metric_fmt,
      filter_signature, filters, status, version, created_by, updated_by,
      approved_by, approved_at
    ) values (
      p_client_id, p_report_month, p_metric_key, p_metric_label, p_metric_fmt,
      p_filter_signature, coalesce(p_filters, '{}'::jsonb), p_status, v_next_version,
      p_actor, p_actor, case when p_status = 'approved' then p_actor end,
      case when p_status = 'approved' then now() end
    ) returning id into v_draft_id;
  else
    update report_drafts set
      metric_label = p_metric_label,
      metric_fmt = p_metric_fmt,
      filters = coalesce(p_filters, '{}'::jsonb),
      status = p_status,
      version = v_next_version,
      updated_by = p_actor,
      updated_at = now(),
      approved_by = case when p_status = 'approved' then p_actor else null end,
      approved_at = case when p_status = 'approved' then now() else null end
    where id = v_draft_id;
  end if;

  delete from report_findings where draft_id = v_draft_id;
  insert into report_findings (
    draft_id, finding_key, rank, dimension, contributor, period_label,
    delta_pct, from_value, to_value, review_status, importance, context, recommendation
  )
  select
    v_draft_id, item->>'id', (item->>'rank')::integer, item->>'dimension',
    item->>'contributor', item->>'period', (item->>'deltaPct')::numeric,
    (item->>'from')::numeric, (item->>'to')::numeric, item->>'status',
    item->>'importance', coalesce(item->>'context', ''),
    coalesce(item->>'recommendation', '')
  from jsonb_array_elements(coalesce(p_findings, '[]'::jsonb)) item;

  insert into report_draft_versions (draft_id, version, status, snapshot, saved_by)
  values (
    v_draft_id,
    v_next_version,
    p_status,
    jsonb_build_object(
      'clientId', p_client_id,
      'reportMonth', to_char(p_report_month, 'YYYY-MM'),
      'metricKey', p_metric_key,
      'metricLabel', p_metric_label,
      'metricFmt', p_metric_fmt,
      'filterSignature', p_filter_signature,
      'filters', coalesce(p_filters, '{}'::jsonb),
      'status', p_status,
      'findings', coalesce(p_findings, '[]'::jsonb)
    ),
    p_actor
  );

  return jsonb_build_object('draftId', v_draft_id, 'version', v_next_version, 'status', p_status);
end;
$$;

revoke all on function save_report_draft(text, date, text, text, text, text, jsonb, text, uuid, jsonb, integer)
  from public, anon, authenticated;
grant execute on function save_report_draft(text, date, text, text, text, text, jsonb, text, uuid, jsonb, integer)
  to service_role;

-- Remove the unversioned write path once the concurrency-safe replacement is
-- available. Only the server-side service role can call the new function.
drop function if exists save_report_draft(text, date, text, text, text, text, jsonb, text, uuid, jsonb);

commit;
