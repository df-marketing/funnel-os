-- GU/GS -> GT business-event boundary.
-- Disabled by default twice: the HTTP route requires an explicit environment
-- switch and every source/company binding starts disabled. Applying this
-- migration alone cannot route or count any external data.

create table if not exists integration_source_bindings (
  source_system text not null check (source_system in ('gu', 'gs')),
  source_company_id text not null,
  gt_client_id text not null,
  enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (source_system, source_company_id),
  unique (source_system, gt_client_id)
);

create table if not exists integration_business_events (
  business_event_id uuid primary key default gen_random_uuid(),
  gt_client_id text not null,
  origin_system text not null check (origin_system in ('gu', 'gs')),
  origin_event_id text not null,
  contract_version text not null,
  event_kind text not null check (event_kind in ('enquiry', 'acquisition', 'purchase', 'audit')),
  event_name text,
  subject_key text not null,
  occurred_at timestamptz not null,
  received_at timestamptz not null default now(),
  product_ref text,
  stage_ref text,
  requested_round_id text,
  resolved_round_id text references rounds(round_id),
  amount numeric(14,2),
  currency text,
  payload_hash text not null,
  payload jsonb not null,
  corrects_business_event_id uuid references integration_business_events(business_event_id),
  superseded_by_business_event_id uuid references integration_business_events(business_event_id),
  projection_status text not null check (projection_status in (
    'pending', 'counted', 'pending_round', 'not_counted_audit', 'superseded'
  )),
  projected_event_id uuid references events(event_id),
  unique (gt_client_id, origin_system, origin_event_id)
);

create index if not exists integration_business_events_client_time_idx
  on integration_business_events (gt_client_id, occurred_at);
create index if not exists integration_business_events_origin_idx
  on integration_business_events (origin_system, origin_event_id);

create table if not exists integration_transport_receipts (
  receipt_id uuid primary key default gen_random_uuid(),
  transport_source text not null check (transport_source in ('gu', 'gs')),
  source_company_id text not null,
  delivery_id text not null,
  gt_client_id text not null,
  business_event_id uuid references integration_business_events(business_event_id),
  payload_hash text not null,
  result text not null check (result in ('accepted', 'duplicate', 'conflict', 'rejected')),
  detail text,
  received_at timestamptz not null default now(),
  unique (transport_source, source_company_id, delivery_id)
);

alter table integration_source_bindings enable row level security;
alter table integration_business_events enable row level security;
alter table integration_transport_receipts enable row level security;

revoke all on integration_source_bindings from public, anon, authenticated;
revoke all on integration_business_events from public, anon, authenticated;
revoke all on integration_transport_receipts from public, anon, authenticated;
grant select, insert, update, delete on integration_source_bindings to service_role;
grant select, insert, update on integration_business_events to service_role;
grant select, insert on integration_transport_receipts to service_role;

create or replace function ingest_integration_event_v1(
  p_transport_source text,
  p_source_company_id text,
  p_delivery_id text,
  p_gt_client_id text,
  p_contract_version text,
  p_origin_system text,
  p_origin_event_id text,
  p_payload_hash text,
  p_event_kind text,
  p_event_name text,
  p_occurred_at timestamptz,
  p_subject_key text,
  p_email text,
  p_phone text,
  p_product_ref text,
  p_stage_ref text,
  p_round_id text,
  p_amount numeric,
  p_currency text,
  p_corrects_origin_event_id text,
  p_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_receipt integration_transport_receipts%rowtype;
  v_existing integration_business_events%rowtype;
  v_corrected integration_business_events%rowtype;
  v_business integration_business_events%rowtype;
  v_binding integration_source_bindings%rowtype;
  v_round_id text;
  v_round_count integer := 0;
  v_contact_id uuid;
  v_projected_id uuid;
  v_projection_status text := 'pending';
  v_is_lead boolean := false;
begin
  select * into v_binding
  from integration_source_bindings
  where source_system = p_transport_source
    and source_company_id = p_source_company_id;

  if not found then
    return jsonb_build_object('result', 'unknown_binding');
  end if;
  if v_binding.gt_client_id <> p_gt_client_id then
    return jsonb_build_object('result', 'tenant_mismatch');
  end if;
  if not v_binding.enabled then
    return jsonb_build_object('result', 'binding_disabled');
  end if;

  -- A delivery ID describes one transport attempt. Reusing it for different
  -- content is a conflict; an exact retry returns the original acknowledgement.
  select * into v_receipt
  from integration_transport_receipts
  where transport_source = p_transport_source
    and source_company_id = p_source_company_id
    and delivery_id = p_delivery_id;
  if found then
    if v_receipt.payload_hash <> p_payload_hash then
      return jsonb_build_object(
        'result', 'delivery_conflict', 'receiptId', v_receipt.receipt_id,
        'receivedAt', v_receipt.received_at
      );
    end if;
    select * into v_existing from integration_business_events
      where business_event_id = v_receipt.business_event_id;
    return jsonb_build_object(
      'result', 'duplicate', 'receiptId', v_receipt.receipt_id,
      'businessEventId', v_receipt.business_event_id,
      'projectedEventId', v_existing.projected_event_id,
      'projectionStatus', v_existing.projection_status,
      'counted', v_existing.projected_event_id is not null,
      'receivedAt', v_receipt.received_at
    );
  end if;

  -- The logical key follows the original producer, not the delivery path.
  -- A GU event relayed by GS therefore finds the same row as direct GU delivery.
  select * into v_existing
  from integration_business_events
  where gt_client_id = p_gt_client_id
    and origin_system = p_origin_system
    and origin_event_id = p_origin_event_id;
  if found then
    if v_existing.payload_hash <> p_payload_hash then
      insert into integration_transport_receipts (
        transport_source, source_company_id, delivery_id, gt_client_id,
        business_event_id, payload_hash, result, detail
      ) values (
        p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
        v_existing.business_event_id, p_payload_hash, 'conflict',
        'origin event ID was already accepted with different content'
      ) returning * into v_receipt;
      return jsonb_build_object(
        'result', 'event_conflict', 'receiptId', v_receipt.receipt_id,
        'businessEventId', v_existing.business_event_id,
        'receivedAt', v_receipt.received_at
      );
    end if;
    insert into integration_transport_receipts (
      transport_source, source_company_id, delivery_id, gt_client_id,
      business_event_id, payload_hash, result, detail
    ) values (
      p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
      v_existing.business_event_id, p_payload_hash, 'duplicate', 'logical event already accepted'
    ) returning * into v_receipt;
    return jsonb_build_object(
      'result', 'duplicate', 'receiptId', v_receipt.receipt_id,
      'businessEventId', v_existing.business_event_id,
      'projectedEventId', v_existing.projected_event_id,
      'projectionStatus', v_existing.projection_status,
      'counted', v_existing.projected_event_id is not null,
      'receivedAt', v_receipt.received_at
    );
  end if;

  if p_corrects_origin_event_id is not null then
    select * into v_corrected
    from integration_business_events
    where gt_client_id = p_gt_client_id
      and origin_system = p_origin_system
      and origin_event_id = p_corrects_origin_event_id
      and superseded_by_business_event_id is null;
    if not found then
      insert into integration_transport_receipts (
        transport_source, source_company_id, delivery_id, gt_client_id,
        payload_hash, result, detail
      ) values (
        p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
        p_payload_hash, 'rejected', 'correction target does not exist or was already superseded'
      ) returning * into v_receipt;
      return jsonb_build_object('result', 'correction_target_missing', 'receiptId', v_receipt.receipt_id, 'receivedAt', v_receipt.received_at);
    end if;
    if v_corrected.event_kind <> p_event_kind then
      insert into integration_transport_receipts (
        transport_source, source_company_id, delivery_id, gt_client_id,
        business_event_id, payload_hash, result, detail
      ) values (
        p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
        v_corrected.business_event_id, p_payload_hash, 'rejected', 'correction cannot change event kind'
      ) returning * into v_receipt;
      return jsonb_build_object('result', 'correction_kind_mismatch', 'receiptId', v_receipt.receipt_id, 'receivedAt', v_receipt.received_at);
    end if;
  end if;

  -- Reporting facts require an unambiguous GT round. A missing round is retained
  -- as a pending canonical fact and is explicitly not counted.
  if p_round_id is not null then
    select round_id into v_round_id from rounds
      where round_id = p_round_id and client_id = p_gt_client_id;
  else
    select min(round_id), count(*) into v_round_id, v_round_count
    from rounds
    where client_id = p_gt_client_id
      and (p_occurred_at at time zone 'UTC')::date between start_date and end_date;
    if v_round_count <> 1 then v_round_id := null; end if;
  end if;

  if p_event_kind = 'audit' then
    v_projection_status := 'not_counted_audit';
  elsif v_round_id is null then
    v_projection_status := 'pending_round';
  else
    select contact_id into v_contact_id
    from contacts
    where client_id = p_gt_client_id
      and ((p_email is not null and email = p_email) or (p_phone is not null and phone = p_phone))
    order by case when p_email is not null and email = p_email then 0 else 1 end
    limit 1;
    if v_contact_id is null then
      insert into contacts (client_id, email, phone)
      values (p_gt_client_id, p_email, p_phone)
      returning contact_id into v_contact_id;
    end if;
    select exists(
      select 1 from events
      where contact_id = v_contact_id and event_type = 'lead' and event_date <= p_occurred_at
    ) into v_is_lead;
    v_projection_status := 'counted';
  end if;

  -- Never leave an older counted fact active while accepting an uncounted
  -- correction. The producer must fix the round and retry with a new delivery.
  if p_corrects_origin_event_id is not null
     and v_corrected.projected_event_id is not null
     and v_projection_status <> 'counted' then
    insert into integration_transport_receipts (
      transport_source, source_company_id, delivery_id, gt_client_id,
      business_event_id, payload_hash, result, detail
    ) values (
      p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
      v_corrected.business_event_id, p_payload_hash, 'rejected', 'counted correction needs a valid GT round'
    ) returning * into v_receipt;
    return jsonb_build_object('result', 'correction_round_required', 'receiptId', v_receipt.receipt_id, 'receivedAt', v_receipt.received_at);
  end if;

  insert into integration_business_events (
    gt_client_id, origin_system, origin_event_id, contract_version,
    event_kind, event_name, subject_key, occurred_at, product_ref, stage_ref,
    requested_round_id, resolved_round_id, amount, currency, payload_hash,
    payload, corrects_business_event_id, projection_status
  ) values (
    p_gt_client_id, p_origin_system, p_origin_event_id, p_contract_version,
    p_event_kind, p_event_name, p_subject_key, p_occurred_at, p_product_ref, p_stage_ref,
    p_round_id, v_round_id, p_amount, p_currency, p_payload_hash,
    p_payload, v_corrected.business_event_id, v_projection_status
  ) returning * into v_business;

  if v_projection_status = 'counted' then
    if v_corrected.projected_event_id is not null then
      v_projected_id := v_corrected.projected_event_id;
      update events set
        contact_id = v_contact_id,
        round_id = v_round_id,
        event_type = case when p_event_kind = 'purchase' then 'sale' else 'lead' end,
        event_date = p_occurred_at,
        lead_round_id = case when p_event_kind in ('enquiry', 'acquisition') then v_round_id else lead_round_id end,
        attribution_method = 'integration',
        source = upper(p_origin_system),
        product = case when lower(coalesce(p_product_ref, '')) in ('preview', 'middle') then lower(p_product_ref) else null end,
        amount = case when p_event_kind = 'purchase' then p_amount else null end,
        refund_amount = case when p_event_kind = 'purchase' then 0 else refund_amount end,
        is_lead = case when p_event_kind = 'purchase' then v_is_lead else true end
      where event_id = v_projected_id;
    else
      insert into events (
        contact_id, round_id, event_type, event_date, lead_round_id,
        attribution_method, source, product, amount, refund_amount, is_lead
      ) values (
        v_contact_id, v_round_id,
        case when p_event_kind = 'purchase' then 'sale' else 'lead' end,
        p_occurred_at,
        case when p_event_kind in ('enquiry', 'acquisition') then v_round_id else null end,
        'integration', upper(p_origin_system),
        case when lower(coalesce(p_product_ref, '')) in ('preview', 'middle') then lower(p_product_ref) else null end,
        case when p_event_kind = 'purchase' then p_amount else null end,
        0,
        case when p_event_kind = 'purchase' then v_is_lead else true end
      ) returning event_id into v_projected_id;
    end if;
    update integration_business_events
      set projected_event_id = v_projected_id
      where business_event_id = v_business.business_event_id;
  end if;

  if v_corrected.business_event_id is not null then
    update integration_business_events
      set superseded_by_business_event_id = v_business.business_event_id,
          projection_status = 'superseded'
      where business_event_id = v_corrected.business_event_id;
  end if;

  insert into integration_transport_receipts (
    transport_source, source_company_id, delivery_id, gt_client_id,
    business_event_id, payload_hash, result, detail
  ) values (
    p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
    v_business.business_event_id, p_payload_hash, 'accepted',
    case when v_projection_status = 'counted' then 'saved and counted' else 'saved but not counted' end
  ) returning * into v_receipt;

  return jsonb_build_object(
    'result', 'accepted', 'receiptId', v_receipt.receipt_id,
    'businessEventId', v_business.business_event_id,
    'projectedEventId', v_projected_id,
    'projectionStatus', v_projection_status,
    'counted', v_projected_id is not null,
    'receivedAt', v_receipt.received_at
  );
end;
$$;

revoke all on function ingest_integration_event_v1(
  text, text, text, text, text, text, text, text, text, text,
  timestamptz, text, text, text, text, text, text, numeric, text, text, jsonb
) from public, anon, authenticated;
grant execute on function ingest_integration_event_v1(
  text, text, text, text, text, text, text, text, text, text,
  timestamptz, text, text, text, text, text, text, numeric, text, text, jsonb
) to service_role;
