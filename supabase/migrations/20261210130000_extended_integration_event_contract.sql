-- Contract 1.1 adds explicit CRM, nurture, refund and retention evidence.
-- Existing 1.0 behavior is unchanged. New non-financial meanings are retained
-- canonically and are not forced into GT's lead/attendance/sale facts without
-- an explicit tenant mapping. Refunds project only when their authoritative
-- purchase transaction can be resolved unambiguously.

alter table integration_business_events
  add column if not exists transaction_ref text,
  add column if not exists reverses_transaction_ref text,
  add column if not exists authoritative_source text;

do $$
declare v_name text;
begin
  select conname into v_name from pg_constraint
  where conrelid = 'integration_business_events'::regclass
    and contype = 'c' and pg_get_constraintdef(oid) like '%event_kind%';
  if v_name is not null then execute format('alter table integration_business_events drop constraint %I', v_name); end if;
  select conname into v_name from pg_constraint
  where conrelid = 'integration_business_events'::regclass
    and contype = 'c' and pg_get_constraintdef(oid) like '%projection_status%';
  if v_name is not null then execute format('alter table integration_business_events drop constraint %I', v_name); end if;
end $$;

alter table integration_business_events
  add constraint integration_business_events_kind_v11_check check (event_kind in (
    'enquiry', 'acquisition', 'purchase', 'audit', 'crm_progression',
    'qualification', 'nurture', 'refund', 'retention'
  )),
  add constraint integration_business_events_projection_v11_check check (projection_status in (
    'pending', 'counted', 'pending_round', 'pending_mapping',
    'pending_transaction', 'not_counted_audit', 'not_counted_evidence', 'superseded'
  ));

create index if not exists integration_business_events_transaction_identity
  on integration_business_events(gt_client_id, origin_system, transaction_ref)
  where transaction_ref is not null and event_kind in ('purchase', 'refund');
create index if not exists integration_business_events_reversal_lookup
  on integration_business_events(gt_client_id, reverses_transaction_ref)
  where reverses_transaction_ref is not null;

create or replace function ingest_integration_event_v2(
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
  p_payload jsonb,
  p_transaction_ref text,
  p_reverses_transaction_ref text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_decision jsonb;
  v_binding integration_source_bindings%rowtype;
  v_receipt integration_transport_receipts%rowtype;
  v_existing integration_business_events%rowtype;
  v_corrected integration_business_events%rowtype;
  v_purchase integration_business_events%rowtype;
  v_business integration_business_events%rowtype;
  v_round_id text;
  v_round_count integer := 0;
  v_projection_status text;
  v_refund_total numeric(14,2);
  v_refund_date date;
  v_transaction_owner integration_business_events%rowtype;
begin
  if p_contract_version <> '1.1' then
    return jsonb_build_object('result', 'unsupported_contract');
  end if;

  -- Preserve the proven 1.0 projection behavior for the original meanings.
  if p_event_kind in ('enquiry', 'acquisition', 'purchase', 'audit') then
    if p_event_kind = 'purchase' then
      select * into v_transaction_owner from integration_business_events
      where gt_client_id = p_gt_client_id and origin_system = p_origin_system
        and transaction_ref = p_transaction_ref and superseded_by_business_event_id is null
      limit 1;
      if found and v_transaction_owner.origin_event_id <> coalesce(p_corrects_origin_event_id, p_origin_event_id) then
        return jsonb_build_object('result', 'transaction_conflict', 'businessEventId', v_transaction_owner.business_event_id);
      end if;
    end if;
    v_decision := ingest_integration_event_v1(
      p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
      p_contract_version, p_origin_system, p_origin_event_id, p_payload_hash,
      p_event_kind, p_event_name, p_occurred_at, p_subject_key, p_email, p_phone,
      p_product_ref, p_stage_ref, p_round_id, p_amount, p_currency,
      p_corrects_origin_event_id, p_payload
    );
    if p_event_kind = 'purchase' and v_decision->>'result' = 'accepted' then
      update integration_business_events set
        transaction_ref = p_transaction_ref,
        authoritative_source = p_origin_system
      where business_event_id = (v_decision->>'businessEventId')::uuid;
    end if;
    return v_decision;
  end if;

  select * into v_binding from integration_source_bindings
  where source_system = p_transport_source and source_company_id = p_source_company_id;
  if not found then return jsonb_build_object('result', 'unknown_binding'); end if;
  if v_binding.gt_client_id <> p_gt_client_id then return jsonb_build_object('result', 'tenant_mismatch'); end if;
  if not v_binding.enabled then return jsonb_build_object('result', 'binding_disabled'); end if;

  select * into v_receipt from integration_transport_receipts
  where transport_source = p_transport_source and source_company_id = p_source_company_id
    and delivery_id = p_delivery_id;
  if found then
    if v_receipt.payload_hash <> p_payload_hash then
      return jsonb_build_object('result', 'delivery_conflict', 'receiptId', v_receipt.receipt_id, 'receivedAt', v_receipt.received_at);
    end if;
    select * into v_existing from integration_business_events where business_event_id = v_receipt.business_event_id;
    return jsonb_build_object(
      'result', 'duplicate', 'receiptId', v_receipt.receipt_id,
      'businessEventId', v_receipt.business_event_id,
      'projectedEventId', v_existing.projected_event_id,
      'projectionStatus', v_existing.projection_status,
      'counted', v_existing.projected_event_id is not null,
      'receivedAt', v_receipt.received_at
    );
  end if;

  select * into v_existing from integration_business_events
  where gt_client_id = p_gt_client_id and origin_system = p_origin_system
    and origin_event_id = p_origin_event_id;
  if found then
    if v_existing.payload_hash <> p_payload_hash then
      insert into integration_transport_receipts(
        transport_source, source_company_id, delivery_id, gt_client_id,
        business_event_id, payload_hash, result, detail
      ) values (
        p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
        v_existing.business_event_id, p_payload_hash, 'conflict',
        'origin event ID was already accepted with different content'
      ) returning * into v_receipt;
      return jsonb_build_object('result', 'event_conflict', 'receiptId', v_receipt.receipt_id, 'businessEventId', v_existing.business_event_id, 'receivedAt', v_receipt.received_at);
    end if;
    insert into integration_transport_receipts(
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

  select * into v_transaction_owner from integration_business_events
  where gt_client_id = p_gt_client_id and origin_system = p_origin_system
    and transaction_ref = p_transaction_ref and superseded_by_business_event_id is null
  limit 1;
  if found and v_transaction_owner.origin_event_id <> coalesce(p_corrects_origin_event_id, p_origin_event_id) then
    return jsonb_build_object('result', 'transaction_conflict', 'businessEventId', v_transaction_owner.business_event_id);
  end if;

  if p_corrects_origin_event_id is not null then
    select * into v_corrected from integration_business_events
    where gt_client_id = p_gt_client_id and origin_system = p_origin_system
      and origin_event_id = p_corrects_origin_event_id
      and superseded_by_business_event_id is null;
    if not found then
      insert into integration_transport_receipts(
        transport_source, source_company_id, delivery_id, gt_client_id,
        payload_hash, result, detail
      ) values (
        p_transport_source, p_source_company_id, p_delivery_id, p_gt_client_id,
        p_payload_hash, 'rejected', 'correction target does not exist or was already superseded'
      ) returning * into v_receipt;
      return jsonb_build_object('result', 'correction_target_missing', 'receiptId', v_receipt.receipt_id, 'receivedAt', v_receipt.received_at);
    end if;
    if v_corrected.event_kind <> p_event_kind then
      return jsonb_build_object('result', 'correction_kind_mismatch');
    end if;
  end if;

  if p_round_id is not null then
    select round_id into v_round_id from rounds where round_id = p_round_id and client_id = p_gt_client_id;
  else
    select min(round_id), count(*) into v_round_id, v_round_count from rounds
    where client_id = p_gt_client_id
      and (p_occurred_at at time zone coalesce(v_binding.reporting_timezone, 'UTC'))::date between start_date and end_date;
    if v_round_count <> 1 then v_round_id := null; end if;
  end if;

  if p_event_kind in ('crm_progression', 'qualification') then
    v_projection_status := case when v_round_id is null then 'pending_round' else 'pending_mapping' end;
  elsif p_event_kind = 'refund' then
    select * into v_purchase from integration_business_events
    where gt_client_id = p_gt_client_id and event_kind = 'purchase'
      and transaction_ref = p_reverses_transaction_ref
      and superseded_by_business_event_id is null
    order by received_at desc limit 1;
    if not found or v_purchase.projected_event_id is null or v_purchase.currency <> p_currency then
      v_projection_status := 'pending_transaction';
    else
      v_round_id := coalesce(v_round_id, v_purchase.resolved_round_id);
      v_projection_status := 'counted';
    end if;
  else
    v_projection_status := 'not_counted_evidence';
  end if;

  insert into integration_business_events(
    gt_client_id, origin_system, origin_event_id, contract_version,
    event_kind, event_name, subject_key, occurred_at, product_ref, stage_ref,
    requested_round_id, resolved_round_id, amount, currency, payload_hash,
    payload, corrects_business_event_id, projection_status,
    transaction_ref, reverses_transaction_ref, authoritative_source, projected_event_id
  ) values (
    p_gt_client_id, p_origin_system, p_origin_event_id, p_contract_version,
    p_event_kind, p_event_name, p_subject_key, p_occurred_at, p_product_ref, p_stage_ref,
    p_round_id, v_round_id, p_amount, p_currency, p_payload_hash,
    p_payload, v_corrected.business_event_id, v_projection_status,
    p_transaction_ref, p_reverses_transaction_ref, p_origin_system,
    case when v_projection_status = 'counted' then v_purchase.projected_event_id else null end
  ) returning * into v_business;

  if v_corrected.business_event_id is not null then
    update integration_business_events set
      superseded_by_business_event_id = v_business.business_event_id,
      projection_status = 'superseded'
    where business_event_id = v_corrected.business_event_id;
  end if;

  if p_event_kind = 'refund' and v_projection_status = 'counted' then
    select coalesce(sum(amount), 0), max(occurred_at::date)
      into v_refund_total, v_refund_date
    from integration_business_events
    where gt_client_id = p_gt_client_id and event_kind = 'refund'
      and reverses_transaction_ref = p_reverses_transaction_ref
      and projection_status = 'counted' and superseded_by_business_event_id is null;
    update events set refund_amount = v_refund_total, refund_date = v_refund_date
    where event_id = v_purchase.projected_event_id;
  end if;

  insert into integration_transport_receipts(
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
    'projectedEventId', v_business.projected_event_id,
    'projectionStatus', v_projection_status,
    'counted', v_business.projected_event_id is not null,
    'receivedAt', v_receipt.received_at
  );
end;
$$;

revoke all on function ingest_integration_event_v2(
  text, text, text, text, text, text, text, text, text, text,
  timestamptz, text, text, text, text, text, text, numeric, text, text,
  jsonb, text, text
) from public, anon, authenticated;
grant execute on function ingest_integration_event_v2(
  text, text, text, text, text, text, text, text, text, text,
  timestamptz, text, text, text, text, text, text, numeric, text, text,
  jsonb, text, text
) to service_role;

comment on function ingest_integration_event_v2(
  text, text, text, text, text, text, text, text, text, text,
  timestamptz, text, text, text, text, text, text, numeric, text, text,
  jsonb, text, text
) is 'Contract 1.1 canonical ingestion. New meanings stay uncounted until an explicit GT mapping or transaction lineage permits projection.';
