-- By round has always answered an acquisition question: which credited round
-- produced this outcome? This adds a second, read-only cut which matches the
-- actual event date to the configured round date windows. No event, round or
-- attribution row is rewritten.

begin;

create or replace view v_event_round_events as
with campaign_dimensions as materialized (select * from v_campaign_dimensions),
entry_context as materialized (select * from v_contact_entry),
prepared as materialized (
  select
    a.client_id, a.event_id, a.contact_id, a.round_id, a.event_type,
    a.event_date, a.product, a.amount, a.refund_amount, a.attr_weight,
    a.attr_utm_campaign, a.attr_ad_set, a.attr_ad, a.attr_source,
    occ.round_id as event_round_id,
    occ.product_id as event_product_id,
    coalesce(d.market, occ.country) as event_country,
    fo_round_anchor(occ.code, occ.start_date, occ.end_date) as event_anchor,
    case
      when a.event_type = 'attendance' then c.attr_ad_set
      when a.event_type = 'sale' then a.attr_ad_set
      else a.ad_set
    end as attr_audience
  from v_event_attribution a
  -- The event-date view means the date, not whichever round currently owns
  -- attribution. Prefer the stored event round only when overlapping round
  -- windows both cover the same day; otherwise the calendar match decides.
  join lateral (
    select rr.*
    from rounds rr
    where rr.client_id = a.client_id
      and rr.product_id is not distinct from a.product_id
      and (a.event_date at time zone 'Asia/Singapore')::date between rr.start_date and rr.end_date
    order by case when rr.round_id = a.round_id then 0 else 1 end,
             rr.start_date desc, rr.round_id
    limit 1
  ) occ on true
  left join campaign_dimensions d
    on d.client_id = a.client_id
   and d.campaign is not distinct from coalesce(a.utm_campaign, a.attr_utm_campaign)
  left join entry_context c
    on c.client_id = a.client_id and c.contact_id = a.contact_id
),
source_map as materialized (
  select k.client_id, k.campaign, k.ad_set, k.ad, k.source,
         fo_resolve(k.client_id, 'source', k.campaign, k.ad_set, k.ad, k.source) as resolved
  from (
    select distinct client_id, attr_utm_campaign as campaign,
           attr_ad_set as ad_set, attr_ad as ad, attr_source as source
    from prepared
  ) k
)
select
  p.client_id, p.event_id, p.contact_id, p.event_round_id as round_id, p.event_type,
  p.event_date, p.product, p.amount, p.refund_amount, p.attr_weight,
  coalesce(s.resolved, p.attr_source) as attr_source,
  p.attr_audience
from prepared p
left join source_map s
  on  s.client_id = p.client_id
  and s.campaign is not distinct from p.attr_utm_campaign
  and s.ad_set   is not distinct from p.attr_ad_set
  and s.ad       is not distinct from p.attr_ad
  and s.source   is not distinct from p.attr_source
where fo_filter_people_ok(p.event_product_id, p.event_country, p.event_anchor)
  and fo_filter_source_ok(coalesce(s.resolved, p.attr_source, 'Unattributed'))
  and fo_filter_audience_ok(coalesce(nullif(btrim(p.attr_audience), ''), '(unsplit)'));

grant select on v_event_round_events to anon, authenticated;

create or replace view v_metrics_by_event_round as
with ads as (
  select client_id, round_id, sum(spend) as spend,
         coalesce(sum(reach) filter (where nullif(btrim(ad_set), '') is null), sum(reach)) as reach,
         sum(impressions) as impressions, sum(clicks) as clicks, count(*) as ad_rows
  from v_ads group by client_id, round_id
),
ev as (
  select client_id, round_id,
         count(*) filter (where event_type = 'lead') as leads,
         count(*) filter (where event_type = 'attendance') as attendance
  from v_event_round_events
  group by client_id, round_id
),
sales as (
  select client_id, round_id,
         sum(attr_weight) filter (where product = 'preview') as prev_buy,
         sum(attr_weight) filter (where product = 'middle') as mid_buy,
         sum((amount - coalesce(refund_amount, 0)) * attr_weight) filter (where product = 'preview') as prev_rev,
         sum((amount - coalesce(refund_amount, 0)) * attr_weight) filter (where product = 'middle') as mid_rev,
         sum(attr_weight) filter (where product = 'preview' and attr_source = 'Paid Ads') as paid_prev_buy,
         sum((amount - coalesce(refund_amount, 0)) * attr_weight)
           filter (where product = 'preview' and attr_source = 'Paid Ads') as paid_prev_rev,
         sum((amount - coalesce(refund_amount, 0)) * attr_weight)
           filter (where product = 'middle' and attr_source = 'Paid Ads') as paid_mid_rev
  from v_event_round_events
  where event_type = 'sale'
  group by client_id, round_id
),
lead_seen as (
  select distinct r.client_id from events e join rounds r on r.round_id=e.round_id where e.event_type='lead'
),
attendance_seen as (
  select distinct r.client_id from events e join rounds r on r.round_id=e.round_id where e.event_type='attendance'
),
sales_seen as (
  select distinct r.client_id from events e join rounds r on r.round_id=e.round_id where e.event_type='sale'
)
select
  r.client_id, r.round_id as cut_key, r.round_id as cut_label,
  to_char(r.start_date, 'Mon DD') || ' – ' || to_char(r.end_date, 'DD') as cut_sub,
  r.start_date,
  fo_paid_returns(
    fo_metrics(
      coalesce(ads.ad_rows, 0) > 0,
      ads.spend, ads.reach::bigint, ads.impressions, ads.clicks,
      case when ls.client_id is not null then coalesce(ev.leads, 0) end,
      case when ats.client_id is not null then coalesce(ev.attendance, 0) end,
      case when ss.client_id is not null then coalesce(sales.prev_buy, 0) end,
      case when ss.client_id is not null then coalesce(sales.mid_buy, 0) end,
      case when ss.client_id is not null then coalesce(sales.prev_rev, 0) end,
      case when ss.client_id is not null then coalesce(sales.mid_rev, 0) end,
      p.preview_price, p.middle_price
    ),
    case when ss.client_id is not null then coalesce(sales.paid_prev_buy, 0) end,
    case when ss.client_id is not null then coalesce(sales.paid_prev_rev, 0) end,
    case when ss.client_id is not null then coalesce(sales.paid_mid_rev, 0) end
  ) as m
from v_rounds r
left join ads on ads.client_id=r.client_id and ads.round_id=r.round_id
left join ev on ev.client_id=r.client_id and ev.round_id=r.round_id
left join sales on sales.client_id=r.client_id and sales.round_id=r.round_id
left join lead_seen ls on ls.client_id=r.client_id
left join attendance_seen ats on ats.client_id=r.client_id
left join sales_seen ss on ss.client_id=r.client_id
left join v_client_prices p on p.client_id=r.client_id
order by r.client_id, r.start_date;

create or replace view v_metrics_event_total as
with ads as (
  select client_id, sum(spend) as spend,
         coalesce(sum(reach) filter (where nullif(btrim(ad_set), '') is null), sum(reach)) as reach,
         sum(impressions) as impressions, sum(clicks) as clicks, count(*) as ad_rows
  from v_ads group by client_id
),
ev as (
  select client_id,
         count(*) filter (where event_type='lead') as leads,
         count(*) filter (where event_type='attendance') as attendance
  from v_event_round_events group by client_id
),
sales as (
  select client_id,
         sum(attr_weight) filter (where product='preview') as prev_buy,
         sum(attr_weight) filter (where product='middle') as mid_buy,
         sum((amount-coalesce(refund_amount,0))*attr_weight) filter (where product='preview') as prev_rev,
         sum((amount-coalesce(refund_amount,0))*attr_weight) filter (where product='middle') as mid_rev,
         sum(attr_weight) filter (where product='preview' and attr_source='Paid Ads') as paid_prev_buy,
         sum((amount-coalesce(refund_amount,0))*attr_weight) filter (where product='preview' and attr_source='Paid Ads') as paid_prev_rev,
         sum((amount-coalesce(refund_amount,0))*attr_weight) filter (where product='middle' and attr_source='Paid Ads') as paid_mid_rev
  from v_event_round_events where event_type='sale' group by client_id
),
seen as (
  select r.client_id,
         bool_or(e.event_type='lead') as has_leads,
         bool_or(e.event_type='attendance') as has_attendance,
         bool_or(e.event_type='sale') as has_sales
  from events e join rounds r on r.round_id=e.round_id group by r.client_id
)
select c.client_id, 'TOTAL'::text as cut_key, 'Total'::text as cut_label,
       'all selected event rounds'::text as cut_sub,
  fo_paid_returns(fo_metrics(coalesce(a.ad_rows,0)>0, a.spend, a.reach::bigint,
    a.impressions, a.clicks,
    case when z.has_leads then coalesce(e.leads,0) end,
    case when z.has_attendance then coalesce(e.attendance,0) end,
    case when z.has_sales then coalesce(s.prev_buy,0) end,
    case when z.has_sales then coalesce(s.mid_buy,0) end,
    case when z.has_sales then coalesce(s.prev_rev,0) end,
    case when z.has_sales then coalesce(s.mid_rev,0) end,
    p.preview_price, p.middle_price),
    case when z.has_sales then coalesce(s.paid_prev_buy,0) end,
    case when z.has_sales then coalesce(s.paid_prev_rev,0) end,
    case when z.has_sales then coalesce(s.paid_mid_rev,0) end) as m
from v_clients c
left join ads a on a.client_id=c.client_id
left join ev e on e.client_id=c.client_id
left join sales s on s.client_id=c.client_id
left join seen z on z.client_id=c.client_id
left join v_client_prices p on p.client_id=c.client_id;

create or replace view v_metrics_event_baseline as
select distinct on (client_id) client_id, cut_key, cut_label, cut_sub, m
from v_metrics_by_event_round
where (m->>'spend') is not null and coalesce((m->>'rev')::numeric, 0) > 0
order by client_id, start_date;

grant select on v_metrics_by_event_round, v_metrics_event_total, v_metrics_event_baseline to anon, authenticated;

-- Keep custom journey measurements on the same basis as the core figures.
create or replace function fo_stage_extras(p_view text, p_client text)
returns jsonb language sql stable as $$
  with declared as (
    select jm.metric, jm.metric_key, jm.source, jm.event_type, jm.product
    from journey_metrics jm
    where jm.is_core=false and (jm.client_id is null or jm.client_id=p_client)
  ), wanted as (
    select distinct event_type from declared where source='events' and event_type is not null
  ), acquisition_events as (
    select case p_view
      when 'v_metrics_by_round' then e.round_id when 'v_metrics_baseline' then e.round_id
      when 'v_metrics_by_month' then to_char(fo_round_anchor(r.code,r.start_date,r.end_date),'YYYY-MM')
      when 'v_metrics_by_week' then to_char(date_trunc('week',(e.event_date at time zone 'Asia/Singapore')::date),'IYYY-"W"IW')
      when 'v_metrics_total' then 'TOTAL' when 'v_journey_strip' then 'TOTAL' end as cut_key,
      d.metric_key, count(*)::numeric as n
    from v_events e join v_rounds r on r.round_id=e.round_id
    join declared d on d.source='events' and d.event_type=e.event_type and (d.product is null or e.product=d.product)
    where r.client_id=p_client and e.event_type in (select event_type from wanted)
      and p_view not in ('v_metrics_by_event_round','v_metrics_event_baseline','v_metrics_event_total')
      and (select exists(select 1 from declared d2 where d2.source='events'))
    group by 1,2
  ), event_round_events as (
    select case p_view
      when 'v_metrics_by_event_round' then e.round_id
      when 'v_metrics_event_baseline' then e.round_id
      when 'v_metrics_event_total' then 'TOTAL' end as cut_key,
      d.metric_key,
      sum(case when e.event_type='sale' then e.attr_weight else 1::numeric end) as n
    from v_event_round_events e
    join declared d on d.source='events' and d.event_type=e.event_type and (d.product is null or e.product=d.product)
    where e.client_id=p_client and e.event_type in (select event_type from wanted)
      and p_view in ('v_metrics_by_event_round','v_metrics_event_baseline','v_metrics_event_total')
      and (select exists(select 1 from declared d2 where d2.source='events'))
    group by 1,2
  ), ads_counted as (
    select case p_view
      when 'v_metrics_by_round' then a.round_id when 'v_metrics_baseline' then a.round_id
      when 'v_metrics_by_event_round' then a.round_id when 'v_metrics_event_baseline' then a.round_id
      when 'v_metrics_by_month' then to_char(fo_round_anchor(r.code,r.start_date,r.end_date),'YYYY-MM')
      when 'v_metrics_by_week' then to_char(date_trunc('week',a.date),'IYYY-"W"IW')
      when 'v_metrics_total' then 'TOTAL' when 'v_metrics_event_total' then 'TOTAL'
      when 'v_journey_strip' then 'TOTAL' end as cut_key,
      d.metric_key, sum((a.measures->>d.metric)::numeric) as n
    from v_ads_measures a join v_rounds r on r.round_id=a.round_id
    join declared d on d.source='ads' and a.measures ? d.metric
    where r.client_id=p_client and (select exists(select 1 from declared d2 where d2.source='ads'))
    group by 1,2
  ), summed as (
    select cut_key,metric_key,sum(n) as n from (
      select * from acquisition_events union all select * from event_round_events union all select * from ads_counted
    ) u where cut_key is not null group by 1,2
  ), per_key as (
    select cut_key,jsonb_object_agg(metric_key,n) as x from summed group by cut_key
  )
  select coalesce(jsonb_object_agg(cut_key,x),'{}'::jsonb) from per_key;
$$;
grant execute on function fo_stage_extras(text,text) to anon, authenticated;

-- The RPC remains the single filtered read boundary. Only its whitelist grows;
-- the signature and every existing caller remain unchanged.
create or replace function fo_cut(
  p_view text, p_client text, p_product text default null, p_channel text default null,
  p_from date default null, p_to date default null, p_offer text default null,
  p_country text default null, p_source text default null, p_periods text default null,
  p_audience text default null, p_attribution text default 'entry'
) returns setof jsonb language plpgsql stable as $$
declare v_order text; v_row text := 'to_jsonb(t)'; v_where text := ''; v_extras jsonb; v_key text;
        v_shared integer;
begin
  v_order := case p_view
    when 'v_metrics_by_month' then 'month_start' when 'v_metrics_by_week' then 'week_start'
    when 'v_metrics_by_round' then 'start_date' when 'v_metrics_by_event_round' then 'start_date'
    when 'v_metrics_by_round_source' then 'start_date, ord'
    when 'v_metrics_by_ad_round' then 'group_key, start_date' when 'v_metrics_by_adset_round' then 'group_key, start_date'
    when 'v_metrics_by_variant_round' then 'group_key, start_date' when 'v_metrics_by_lp_round' then 'group_key, start_date'
    when 'v_metrics_by_offer' then 'start_date' when 'v_metrics_by_source' then 'ord'
    when 'v_metrics_by_adset' then 'ord' when 'v_metrics_by_ad' then 'ord' when 'v_metrics_by_session' then 'ord'
    when 'v_metrics_by_variant' then 'ord' when 'v_metrics_by_lp' then 'ord' when 'v_metrics_this_round' then 'ord'
    when 'v_metrics_total' then 'cut_key' when 'v_metrics_event_total' then 'cut_key'
    when 'v_metrics_baseline' then 'cut_key' when 'v_metrics_event_baseline' then 'cut_key'
    when 'v_journey_strip' then 'stage_order' else null end;
  if v_order is null then raise exception 'fo_cut: % is not a readable cut', p_view; end if;
  perform set_config('funnel.product',coalesce(p_product,''),true);
  perform set_config('funnel.channel',coalesce(p_channel,''),true);
  perform set_config('funnel.country',coalesce(p_country,''),true);
  perform set_config('funnel.source',coalesce(p_source,''),true);
  perform set_config('funnel.periods',coalesce(p_periods,''),true);
  perform set_config('funnel.from',coalesce(p_from::text,''),true);
  perform set_config('funnel.to',coalesce(p_to::text,''),true);
  perform set_config('funnel.audience',coalesce(p_audience,''),true);
  perform set_config('funnel.attribution',coalesce(p_attribution,'entry'),true);
  if p_country is not null then
    perform set_config('funnel.country','',true);
    select count(distinct coalesce(country,'not stated')) into v_shared from v_ads where client_id=p_client and coalesce(spend,0)<>0;
    perform set_config('funnel.country',p_country,true);
    if coalesce(v_shared,0)>1 then
      v_row := 'case when to_jsonb(t) ? ''m'' then jsonb_set(to_jsonb(t), ''{m}'', fo_channel_blind(to_jsonb(t)->''m'')) else to_jsonb(t) end';
    end if;
  end if;
  if p_channel is not null then
    perform set_config('funnel.channel','',true);
    select count(distinct coalesce(channel,'other')) into v_shared from v_ads
      where client_id=p_client and coalesce(spend,0)<>0 and coalesce(channel,'other')<>all(string_to_array(p_channel,','));
    perform set_config('funnel.channel',p_channel,true);
    if coalesce(v_shared,0)>0 then
      v_row := 'case when to_jsonb(t) ? ''m'' then jsonb_set(to_jsonb(t), ''{m}'', fo_channel_blind(to_jsonb(t)->''m'')) else to_jsonb(t) end';
    end if;
  end if;
  if not fo_source_keeps_spend() then
    v_row := 'case when to_jsonb(t) ? ''m'' then jsonb_set(to_jsonb(t), ''{m}'', fo_source_blind(to_jsonb(t)->''m'')) else to_jsonb(t) end';
  end if;
  v_extras := fo_stage_extras(p_view,p_client);
  if v_extras <> '{}'::jsonb then
    v_key := case when p_view='v_journey_strip' then '''TOTAL''' else 't.cut_key' end;
    v_row := 'fo_merge_stage('||v_row||', $3, '||v_key||')';
  end if;
  if p_view='v_metrics_by_offer' and p_offer is not null then
    v_where := ' and product = $2';
    return query execute format('select %s from %I t where client_id = $1%s order by %s',v_row,p_view,v_where,v_order)
      using p_client,p_offer,v_extras;
  else
    return query execute format('select %s from %I t where client_id = $1 order by %s',v_row,p_view,v_order)
      using p_client,p_offer,v_extras;
  end if;
end;
$$;
grant execute on function fo_cut(text,text,text,text,date,date,text,text,text,text,text,text) to anon, authenticated;

commit;

-- Verification after applying to an isolated database:
-- 1. Acquisition calls are byte-for-byte unchanged.
-- 2. Event round sums equal v_metrics_event_total under the same filters.
-- 3. A sale whose round_id differs from attr_round_id moves columns only in
--    v_metrics_by_event_round; no event row changes.
