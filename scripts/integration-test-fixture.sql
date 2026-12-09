-- Isolated GU/GT/GS contract fixture. Never run against production.
begin;

insert into client_journey_config (
  client_id, stage_order, stage_name, client_name, stage_slug, stage_metric,
  stage_rate_label, schema_source, synced_at, schema_version, generated_at
) values
  ('integration_test_a', 1, 'Leads', 'Integration Test Company A', 'leads', 'leads', 'opt-in', 'integration-test', now(), 1, now()),
  ('integration_test_a', 2, 'Purchases', 'Integration Test Company A', 'purchases', 'preview_purchases', 'purchase', 'integration-test', now(), 1, now()),
  ('integration_test_b', 1, 'Leads', 'Integration Test Company B', 'leads', 'leads', 'opt-in', 'integration-test', now(), 1, now()),
  ('integration_test_b', 2, 'Purchases', 'Integration Test Company B', 'purchases', 'preview_purchases', 'purchase', 'integration-test', now(), 1, now())
on conflict (client_id, stage_order) do update set
  stage_name = excluded.stage_name,
  client_name = excluded.client_name,
  stage_slug = excluded.stage_slug,
  stage_metric = excluded.stage_metric,
  stage_rate_label = excluded.stage_rate_label,
  schema_source = excluded.schema_source,
  synced_at = excluded.synced_at,
  schema_version = excluded.schema_version,
  generated_at = excluded.generated_at;

insert into rounds (
  round_id, client_id, start_date, end_date, session_date, session_label,
  product_id, country, market, code
) values
  ('INT-A-1226-01', 'integration_test_a', date '2026-12-01', date '2026-12-31', null, null, null, 'MY', 'MY', '1226-01'),
  ('INT-B-1226-01', 'integration_test_b', date '2026-12-01', date '2026-12-31', null, null, null, 'MY', 'MY', '1226-01')
on conflict (round_id) do update set
  client_id = excluded.client_id,
  start_date = excluded.start_date,
  end_date = excluded.end_date,
  product_id = excluded.product_id,
  country = excluded.country,
  market = excluded.market,
  code = excluded.code;

insert into integration_source_bindings (
  source_system, source_company_id, gt_client_id, enabled
) values
  ('gu', '11111111-1111-4111-8111-111111111111', 'integration_test_a', false),
  ('gs', 'gs-tenant-a', 'integration_test_a', false),
  ('gu', '22222222-2222-4222-8222-222222222222', 'integration_test_b', false),
  ('gs', 'gs-tenant-b', 'integration_test_b', false)
on conflict (source_system, source_company_id) do update set
  gt_client_id = excluded.gt_client_id,
  enabled = false,
  updated_at = now();

commit;
