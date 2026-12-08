begin;

-- Reporting review is deliberately isolated from imported facts and calculated
-- metric views. A draft may be replaced without touching any source event.
create table if not exists report_drafts (
  id uuid primary key default gen_random_uuid(),
  -- GT exposes client ownership through v_clients; older and newer schemas do
  -- not share one physical parent table, so the save function validates it.
  client_id text not null,
  report_month date not null check (extract(day from report_month) = 1),
  metric_key text not null,
  metric_label text not null,
  metric_fmt text not null,
  filter_signature text not null,
  filters jsonb not null default '{}'::jsonb check (jsonb_typeof(filters) = 'object'),
  status text not null default 'draft' check (status in ('draft', 'review', 'approved')),
  created_by uuid references auth.users (id) on delete set null,
  updated_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (client_id, report_month, metric_key, filter_signature)
);

create table if not exists report_findings (
  id uuid primary key default gen_random_uuid(),
  draft_id uuid not null references report_drafts (id) on delete cascade,
  finding_key text not null,
  rank integer not null check (rank > 0),
  dimension text not null,
  contributor text not null,
  period_label text not null,
  delta_pct numeric not null,
  from_value numeric not null,
  to_value numeric not null,
  review_status text not null check (review_status in ('unreviewed', 'selected', 'excluded')),
  importance text not null check (importance in ('high', 'medium', 'low')),
  context text not null default '',
  recommendation text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (draft_id, finding_key)
);

create index if not exists idx_report_drafts_client_month
  on report_drafts (client_id, report_month desc, updated_at desc);
create index if not exists idx_report_findings_draft
  on report_findings (draft_id, rank);

alter table report_drafts enable row level security;
alter table report_findings enable row level security;
revoke all on table report_drafts from public, anon, authenticated;
revoke all on table report_findings from public, anon, authenticated;

-- One transaction replaces the review snapshot. The application route is the
-- only caller; clients never receive direct write access to these tables.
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
  p_findings jsonb
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_draft_id uuid;
begin
  insert into report_drafts (
    client_id, report_month, metric_key, metric_label, metric_fmt,
    filter_signature, filters, status, created_by, updated_by
  ) values (
    p_client_id, p_report_month, p_metric_key, p_metric_label, p_metric_fmt,
    p_filter_signature, coalesce(p_filters, '{}'::jsonb), p_status, p_actor, p_actor
  )
  on conflict (client_id, report_month, metric_key, filter_signature)
  do update set
    metric_label = excluded.metric_label,
    metric_fmt = excluded.metric_fmt,
    filters = excluded.filters,
    status = excluded.status,
    updated_by = excluded.updated_by,
    updated_at = now()
  returning id into v_draft_id;

  delete from report_findings where draft_id = v_draft_id;

  insert into report_findings (
    draft_id, finding_key, rank, dimension, contributor, period_label,
    delta_pct, from_value, to_value, review_status, importance, context, recommendation
  )
  select
    v_draft_id,
    item->>'id',
    (item->>'rank')::integer,
    item->>'dimension',
    item->>'contributor',
    item->>'period',
    (item->>'deltaPct')::numeric,
    (item->>'from')::numeric,
    (item->>'to')::numeric,
    item->>'status',
    item->>'importance',
    coalesce(item->>'context', ''),
    coalesce(item->>'recommendation', '')
  from jsonb_array_elements(coalesce(p_findings, '[]'::jsonb)) item;

  return v_draft_id;
end;
$$;

revoke all on function save_report_draft(text, date, text, text, text, text, jsonb, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function save_report_draft(text, date, text, text, text, text, jsonb, text, uuid, jsonb) to service_role;

commit;
