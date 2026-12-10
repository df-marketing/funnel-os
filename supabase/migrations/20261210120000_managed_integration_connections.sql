-- Managed, tenant-scoped GU / GS connections for GroundTruth.
--
-- Additive and disabled by default. Existing source bindings keep their
-- legacy environment-key behaviour until an operator deliberately issues a
-- scoped credential. Applying this migration does not enable a connection,
-- move a fact, change a projection, or rewrite any existing report.

alter table integration_source_bindings
  add column if not exists binding_id uuid default gen_random_uuid(),
  add column if not exists display_name text,
  add column if not exists environment text not null default 'staging'
    check (environment in ('local', 'staging', 'production')),
  add column if not exists endpoint_url text,
  add column if not exists reporting_timezone text,
  add column if not exists currency text check (currency is null or currency ~ '^[A-Z]{3}$'),
  add column if not exists capabilities text[] not null default '{}',
  add column if not exists auth_mode text not null default 'legacy_env'
    check (auth_mode in ('legacy_env', 'scoped')),
  add column if not exists validation_status text not null default 'not_validated'
    check (validation_status in ('not_validated', 'valid', 'invalid')),
  add column if not exists last_validated_at timestamptz,
  add column if not exists validation_error text,
  add column if not exists configuration jsonb not null default '{}'::jsonb;

create unique index if not exists integration_source_bindings_binding_id_key
  on integration_source_bindings(binding_id);

create table if not exists integration_credentials (
  credential_id uuid primary key default gen_random_uuid(),
  source_system text not null check (source_system in ('gu', 'gs')),
  source_company_id text not null,
  gt_client_id text not null,
  capability text not null check (capability in ('event_write', 'reporting_read', 'schema_read', 'actuals_read', 'intelligence_read')),
  key_prefix text not null,
  secret_hash text,
  encrypted_secret text,
  status text not null default 'active' check (status in ('active', 'revoked')),
  issued_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  rotated_from uuid references integration_credentials(credential_id),
  check ((secret_hash is null) <> (encrypted_secret is null)),
  foreign key (source_system, source_company_id)
    references integration_source_bindings(source_system, source_company_id)
    on update cascade on delete cascade
);

-- Keep an app-first / migration-retry rollout additive when the table already
-- exists from an earlier preview of this migration.
alter table integration_credentials
  drop constraint if exists integration_credentials_capability_check;
alter table integration_credentials
  add constraint integration_credentials_capability_check check (
    capability in ('event_write', 'reporting_read', 'schema_read', 'actuals_read', 'intelligence_read')
  );

create unique index if not exists integration_credentials_one_active_capability
  on integration_credentials(source_system, source_company_id, capability)
  where status = 'active';
create index if not exists integration_credentials_lookup
  on integration_credentials(source_system, source_company_id, gt_client_id, capability, secret_hash)
  where status = 'active';

create table if not exists integration_sync_streams (
  stream_id uuid primary key default gen_random_uuid(),
  source_system text not null check (source_system in ('gu', 'gs')),
  source_company_id text not null,
  gt_client_id text not null,
  stream_key text not null,
  direction text not null check (direction in ('inbound', 'outbound', 'read')),
  endpoint_url text,
  enabled boolean not null default false,
  checkpoint jsonb not null default '{}'::jsonb,
  freshness_target_seconds integer check (freshness_target_seconds is null or freshness_target_seconds > 0),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  pending_count integer not null default 0 check (pending_count >= 0),
  failed_count integer not null default 0 check (failed_count >= 0),
  discrepancy_count integer not null default 0 check (discrepancy_count >= 0),
  updated_at timestamptz not null default now(),
  unique (source_system, source_company_id, stream_key),
  foreign key (source_system, source_company_id)
    references integration_source_bindings(source_system, source_company_id)
    on update cascade on delete cascade
);

create table if not exists integration_entity_mappings (
  mapping_id uuid primary key default gen_random_uuid(),
  gt_client_id text not null,
  source_system text not null check (source_system in ('gu', 'gs')),
  source_company_id text not null,
  entity_type text not null check (entity_type in (
    'client', 'customer', 'product', 'stage', 'segment', 'cohort', 'campaign',
    'ad_set', 'ad', 'asset', 'landing_page', 'experiment', 'event', 'transaction'
  )),
  external_id text not null,
  gt_reference text not null,
  mapping_version integer not null default 1 check (mapping_version > 0),
  active boolean not null default true,
  effective_from timestamptz not null default now(),
  effective_to timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (gt_client_id, source_system, entity_type, external_id, mapping_version),
  foreign key (source_system, source_company_id)
    references integration_source_bindings(source_system, source_company_id)
    on update cascade on delete cascade
);

create table if not exists integration_connection_audit (
  audit_id uuid primary key default gen_random_uuid(),
  gt_client_id text not null,
  source_system text not null check (source_system in ('gu', 'gs')),
  source_company_id text not null,
  action text not null,
  actor_user_id uuid,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table integration_credentials enable row level security;
alter table integration_sync_streams enable row level security;
alter table integration_entity_mappings enable row level security;
alter table integration_connection_audit enable row level security;

revoke all on integration_credentials from public, anon, authenticated;
revoke all on integration_sync_streams from public, anon, authenticated;
revoke all on integration_entity_mappings from public, anon, authenticated;
revoke all on integration_connection_audit from public, anon, authenticated;

grant select, insert, update on integration_credentials to service_role;
grant select, insert, update, delete on integration_sync_streams to service_role;
grant select, insert, update, delete on integration_entity_mappings to service_role;
grant select, insert on integration_connection_audit to service_role;

comment on table integration_credentials is
  'Purpose-scoped integration credentials. Inbound keys are hashed; outbound secrets are encrypted server-side.';
comment on table integration_sync_streams is
  'Durable per-client, per-stream checkpoint and health state. Disabled until a validated operator activation.';

create or replace function rotate_integration_credential(
  p_source_system text,
  p_source_company_id text,
  p_gt_client_id text,
  p_capability text,
  p_key_prefix text,
  p_secret_hash text,
  p_encrypted_secret text
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old uuid;
  v_new uuid;
begin
  if not exists (
    select 1 from integration_source_bindings
    where source_system = p_source_system and source_company_id = p_source_company_id
      and gt_client_id = p_gt_client_id
  ) then raise exception 'source binding does not match the GT client'; end if;
  if (p_secret_hash is null) = (p_encrypted_secret is null) then
    raise exception 'exactly one credential representation is required';
  end if;
  select credential_id into v_old from integration_credentials
  where source_system = p_source_system and source_company_id = p_source_company_id
    and gt_client_id = p_gt_client_id and capability = p_capability and status = 'active'
  for update;
  if v_old is not null then
    update integration_credentials set status = 'revoked', revoked_at = now()
    where credential_id = v_old;
  end if;
  insert into integration_credentials(
    source_system, source_company_id, gt_client_id, capability, key_prefix,
    secret_hash, encrypted_secret, rotated_from
  ) values (
    p_source_system, p_source_company_id, p_gt_client_id, p_capability, p_key_prefix,
    p_secret_hash, p_encrypted_secret, v_old
  ) returning credential_id into v_new;
  return v_new;
end;
$$;

revoke all on function rotate_integration_credential(text, text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function rotate_integration_credential(text, text, text, text, text, text, text)
  to service_role;

create or replace function save_integration_entity_mapping(
  p_gt_client_id text,
  p_source_system text,
  p_source_company_id text,
  p_entity_type text,
  p_external_id text,
  p_gt_reference text,
  p_metadata jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_version integer;
  v_mapping_id uuid;
begin
  if not exists (
    select 1 from integration_source_bindings
    where source_system = p_source_system and source_company_id = p_source_company_id
      and gt_client_id = p_gt_client_id
  ) then raise exception 'source binding does not match the GT client'; end if;
  perform mapping_id from integration_entity_mappings
  where gt_client_id = p_gt_client_id and source_system = p_source_system
    and source_company_id = p_source_company_id and entity_type = p_entity_type
    and external_id = p_external_id and active
  for update;
  select coalesce(max(mapping_version), 0) + 1 into v_version
  from integration_entity_mappings
  where gt_client_id = p_gt_client_id and source_system = p_source_system
    and source_company_id = p_source_company_id and entity_type = p_entity_type
    and external_id = p_external_id;
  update integration_entity_mappings set active = false, effective_to = now()
  where gt_client_id = p_gt_client_id and source_system = p_source_system
    and source_company_id = p_source_company_id and entity_type = p_entity_type
    and external_id = p_external_id and active;
  insert into integration_entity_mappings(
    gt_client_id, source_system, source_company_id, entity_type, external_id,
    gt_reference, mapping_version, metadata
  ) values (
    p_gt_client_id, p_source_system, p_source_company_id, p_entity_type, p_external_id,
    p_gt_reference, v_version, coalesce(p_metadata, '{}'::jsonb)
  ) returning mapping_id into v_mapping_id;
  return jsonb_build_object('mappingId', v_mapping_id, 'mappingVersion', v_version);
end;
$$;

revoke all on function save_integration_entity_mapping(text, text, text, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function save_integration_entity_mapping(text, text, text, text, text, text, jsonb)
  to service_role;
