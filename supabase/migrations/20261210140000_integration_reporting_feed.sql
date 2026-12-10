-- Versioned GS/GU reporting evidence. This is deliberately separate from the
-- existing GT event/import facts: activating a feed cannot restate a report
-- until a later, explicit projection maps its meaning into a GT measurement.

create table if not exists integration_reporting_records (
  record_id uuid primary key default gen_random_uuid(),
  gt_client_id text not null,
  source_system text not null check (source_system in ('gu', 'gs')),
  source_company_id text not null,
  record_type text not null check (record_type in (
    'customer_profile', 'segment_membership', 'commercial_measurement',
    'nurture_outcome', 'retention_measurement', 'experiment_outcome',
    'acquisition_context'
  )),
  external_id text not null,
  source_version text not null,
  observed_at timestamptz not null,
  effective_from timestamptz,
  effective_to timestamptz,
  subject_ref text,
  product_ref text,
  segment_ref text,
  campaign_ref text,
  experiment_ref text,
  transaction_ref text,
  metric_ref text,
  status text,
  value numeric,
  numerator numeric,
  denominator numeric,
  unit text,
  currency text check (currency is null or currency ~ '^[A-Z]{3}$'),
  basis text,
  withdrawn boolean not null default false,
  backfill boolean not null default false,
  corrects_external_id text,
  corrects_source_version text,
  attributes jsonb not null default '{}'::jsonb,
  payload_hash text not null,
  received_at timestamptz not null default now(),
  unique (gt_client_id, source_system, source_company_id, external_id, source_version),
  foreign key (source_system, source_company_id)
    references integration_source_bindings(source_system, source_company_id)
    on update cascade on delete cascade
);

alter table integration_reporting_records
  add column if not exists withdrawn boolean not null default false,
  add column if not exists backfill boolean not null default false,
  add column if not exists corrects_external_id text,
  add column if not exists corrects_source_version text;
alter table integration_reporting_records
  drop constraint if exists integration_reporting_records_correction_pair_check;
alter table integration_reporting_records
  add constraint integration_reporting_records_correction_pair_check
  check ((corrects_external_id is null) = (corrects_source_version is null));

create index if not exists integration_reporting_records_client_time
  on integration_reporting_records(gt_client_id, observed_at desc);
create index if not exists integration_reporting_records_experiment
  on integration_reporting_records(gt_client_id, experiment_ref, observed_at desc)
  where experiment_ref is not null;
create index if not exists integration_reporting_records_segment
  on integration_reporting_records(gt_client_id, segment_ref, observed_at desc)
  where segment_ref is not null;
create index if not exists integration_reporting_records_transaction
  on integration_reporting_records(gt_client_id, transaction_ref)
  where transaction_ref is not null;
create index if not exists integration_reporting_records_correction
  on integration_reporting_records(gt_client_id, source_system, source_company_id, corrects_external_id, corrects_source_version)
  where corrects_external_id is not null;

alter table integration_reporting_records enable row level security;
revoke all on integration_reporting_records from public, anon, authenticated;
grant select, insert, update on integration_reporting_records to service_role;

comment on table integration_reporting_records is
  'Canonical versioned intelligence read from GU/GS. Same ID+version+hash is replay; different hash is a discrepancy; corrections and withdrawals are new versions, never silent rewrites or deletes. Backfill remains evidence and does not automatically trigger actions.';

alter table integration_sync_streams
  add column if not exists lease_token uuid,
  add column if not exists lease_until timestamptz;

create or replace function claim_integration_reporting_streams(p_limit integer default 10)
returns table (
  stream_id uuid,
  source_system text,
  source_company_id text,
  gt_client_id text,
  lease_token uuid
)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with candidates as (
    select s.stream_id
    from integration_sync_streams s
    join integration_source_bindings b
      on b.source_system = s.source_system and b.source_company_id = s.source_company_id
    where s.stream_key = 'reporting_intelligence'
      and s.direction = 'read' and s.enabled and b.enabled
      and (s.lease_until is null or s.lease_until < now())
    order by coalesce(s.last_success_at, '-infinity'::timestamptz), s.updated_at
    for update of s skip locked
    limit greatest(1, least(coalesce(p_limit, 10), 50))
  ), claimed as (
    update integration_sync_streams s set
      lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes',
      last_attempt_at = now(), updated_at = now()
    from candidates c where s.stream_id = c.stream_id
    returning s.stream_id, s.source_system, s.source_company_id, s.gt_client_id, s.lease_token
  )
  select c.stream_id, c.source_system, c.source_company_id, c.gt_client_id, c.lease_token from claimed c;
end;
$$;

revoke all on function claim_integration_reporting_streams(integer) from public, anon, authenticated;
grant execute on function claim_integration_reporting_streams(integer) to service_role;

create or replace function claim_integration_reporting_stream(p_stream_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lease_token uuid;
begin
  update integration_sync_streams s set
    lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes',
    last_attempt_at = now(), updated_at = now()
  where s.stream_id = p_stream_id
    and s.stream_key = 'reporting_intelligence'
    and s.direction = 'read' and s.enabled
    and (s.lease_until is null or s.lease_until < now())
    and exists (
      select 1 from integration_source_bindings b
      where b.source_system = s.source_system
        and b.source_company_id = s.source_company_id
        and b.gt_client_id = s.gt_client_id
        and b.enabled
    )
  returning s.lease_token into v_lease_token;
  return v_lease_token;
end;
$$;

revoke all on function claim_integration_reporting_stream(uuid) from public, anon, authenticated;
grant execute on function claim_integration_reporting_stream(uuid) to service_role;
