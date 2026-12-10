-- Custom journey measurements already reach totals, months and rounds through
-- fo_stage_extras. Step 2 also needs those same facts at the contributor grain
-- it displays. This function is read-only: it derives investigation cuts from
-- existing ads/events and never changes imported rows or established views.
begin;

create or replace function fo_investigation_stage_cuts(
  p_client text,
  p_by_round boolean default true,
  p_product text default null,
  p_channel text default null,
  p_country text default null,
  p_source text default null,
  p_audience text default null,
  p_attribution text default 'entry',
  p_periods text default null
) returns setof jsonb
language plpgsql stable
security definer
set search_path = public
as $$
begin
  perform set_config('funnel.product', coalesce(p_product, ''), true);
  perform set_config('funnel.channel', coalesce(p_channel, ''), true);
  perform set_config('funnel.country', coalesce(p_country, ''), true);
  perform set_config('funnel.source', coalesce(p_source, ''), true);
  perform set_config('funnel.audience', coalesce(p_audience, ''), true);
  perform set_config('funnel.attribution', coalesce(p_attribution, 'entry'), true);
  perform set_config('funnel.periods', coalesce(p_periods, ''), true);

  return query
  with declared as (
    select jm.metric, jm.metric_key, jm.source, jm.event_type, jm.product
    from journey_metrics jm
    where jm.is_core = false
      and (jm.client_id is null or jm.client_id = p_client)
  ),
  ad_facts as (
    select a.client_id, a.round_id, r.start_date, r.end_date,
      nullif(btrim(a.ad_set), '') as audience,
      nullif(btrim(a.ad), '') as creative,
      cd.landing_page,
      'Paid Ads'::text as source_name,
      d.metric_key,
      sum((a.measures ->> d.metric)::numeric) as value
    from v_ads_measures a
    join v_rounds r on r.client_id = a.client_id and r.round_id = a.round_id
    join declared d on d.source = 'ads' and a.measures ? d.metric
    left join v_campaign_dimensions cd
      on cd.client_id = a.client_id and cd.campaign is not distinct from a.campaign
    where a.client_id = p_client
      and fo_source_keeps_spend()
      and (a.measures ->> d.metric) ~ '^-?[0-9]+(\.[0-9]+)?$'
    group by a.client_id, a.round_id, r.start_date, r.end_date,
      nullif(btrim(a.ad_set), ''), nullif(btrim(a.ad), ''),
      cd.landing_page, d.metric_key
  ),
  event_facts as (
    select e.client_id, e.attr_round_id as round_id, r.start_date, r.end_date,
      nullif(btrim(e.ad_set), '') as audience,
      nullif(btrim(e.ad), '') as creative,
      cd.landing_page,
      nullif(btrim(e.variant), '') as variant,
      coalesce(nullif(btrim(e.attr_source), ''), nullif(btrim(e.source), ''), 'Unattributed') as source_name,
      d.metric_key,
      count(*)::numeric as value
    from v_attributed_events e
    join v_rounds r on r.client_id = e.client_id and r.round_id = e.attr_round_id
    join declared d on d.source = 'events' and d.event_type = e.event_type
      and (d.product is null or d.product = e.product)
    left join v_campaign_dimensions cd
      on cd.client_id = e.client_id and cd.campaign is not distinct from e.attr_utm_campaign
    where e.client_id = p_client and e.attr_round_id is not null
    group by e.client_id, e.attr_round_id, r.start_date, r.end_date,
      nullif(btrim(e.ad_set), ''), nullif(btrim(e.ad), ''),
      cd.landing_page, nullif(btrim(e.variant), ''),
      coalesce(nullif(btrim(e.attr_source), ''), nullif(btrim(e.source), ''), 'Unattributed'),
      d.metric_key
  ),
  dimensional as (
    select 'round'::text as dimension, round_id as series_key,
      round_id, start_date, end_date, metric_key, value from ad_facts
    union all
    select 'audience', coalesce(audience, '(unsplit)'), round_id,
      start_date, end_date, metric_key, value from ad_facts
    union all
    select 'creative', coalesce(creative, '(unsplit)'), round_id,
      start_date, end_date, metric_key, value from ad_facts
    union all
    select 'landing', landing_page, round_id,
      start_date, end_date, metric_key, value from ad_facts where landing_page is not null
    union all
    select 'source', source_name, round_id,
      start_date, end_date, metric_key, value from ad_facts
    union all
    select 'round', round_id, round_id,
      start_date, end_date, metric_key, value from event_facts
    union all
    select 'audience', audience, round_id,
      start_date, end_date, metric_key, value from event_facts where audience is not null
    union all
    select 'creative', creative, round_id,
      start_date, end_date, metric_key, value from event_facts where creative is not null
    union all
    select 'landing', landing_page, round_id,
      start_date, end_date, metric_key, value from event_facts where landing_page is not null
    union all
    select 'variant', variant, round_id,
      start_date, end_date, metric_key, value from event_facts where variant is not null
    union all
    select 'source', source_name, round_id,
      start_date, end_date, metric_key, value from event_facts
  ),
  summed as (
    select dimension, series_key, round_id, start_date, end_date,
      metric_key, sum(value) as value
    from dimensional
    where series_key is not null
    group by dimension, series_key, round_id, start_date, end_date, metric_key
  ),
  rolled as (
    select dimension, series_key,
      case when p_by_round or dimension = 'round' then round_id else null end as round_id,
      min(start_date) as start_date, max(end_date) as end_date,
      metric_key, sum(value) as value
    from summed
    group by dimension, series_key,
      case when p_by_round or dimension = 'round' then round_id else null end,
      metric_key
  ),
  cells as (
    select dimension, series_key, round_id, start_date, end_date,
      jsonb_object_agg(metric_key, value) as m
    from rolled
    group by dimension, series_key, round_id, start_date, end_date
  )
  select jsonb_build_object(
    'dimension', c.dimension,
    'cut_key', case
      when c.dimension = 'round' then c.round_id
      when c.dimension = 'source' then c.round_id || '·' || c.series_key
      when p_by_round then c.series_key || '·' || c.round_id
      else c.series_key
    end,
    'cut_label', case
      when c.dimension = 'source' then c.series_key
      when c.dimension = 'round' then c.round_id
      when p_by_round then c.round_id
      else c.series_key
    end,
    'cut_sub', case when p_by_round then to_char(c.start_date, 'Mon DD') else null end,
    'group_key', case
      when c.dimension = 'round' then null
      when c.dimension = 'source' then c.round_id
      when p_by_round then c.series_key
      else null
    end,
    'group_label', case
      when c.dimension = 'round' then null
      when c.dimension = 'source' then c.round_id
      when p_by_round then c.series_key
      else null
    end,
    'group_sub', case
      when c.dimension = 'source' then to_char(c.start_date, 'Mon DD') || ' – ' || to_char(c.end_date, 'DD')
      else null
    end,
    'start_date', c.start_date,
    'm', c.m
  )
  from cells c
  order by c.dimension, c.series_key, c.start_date;
end;
$$;

revoke all on function fo_investigation_stage_cuts(text, boolean, text, text, text, text, text, text, text) from public;
grant execute on function fo_investigation_stage_cuts(text, boolean, text, text, text, text, text, text, text)
  to anon, authenticated, service_role;

notify pgrst, 'reload schema';
commit;
