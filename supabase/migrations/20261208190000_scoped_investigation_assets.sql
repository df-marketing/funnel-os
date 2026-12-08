begin;

-- Investigation reads need only one client's audience/creative history.  The
-- established public asset views intentionally remain unchanged because the
-- comparison tabs depend on their stable shape.  This reporting-only helper
-- applies the client predicate before the expensive attributed-event and ad
-- aggregates are materialised.
create or replace function fo_investigation_asset_metrics(
  p_client text, p_kind text, p_by_round boolean
) returns table(
  client_id text, cut_key text, cut_label text, cut_sub text,
  group_key text, group_label text, group_sub text, start_date date,
  m jsonb, ord integer
)
language sql stable as $$
with attributed as materialized (
  select * from v_attributed_events where client_id = p_client
), ads as (
  select a.client_id, a.round_id,
         coalesce(nullif(btrim(case when p_kind = 'ad' then a.ad else a.ad_set end), ''), '(unsplit)') as asset,
         sum(a.spend) as spend, sum(a.impressions) as impressions,
         sum(a.clicks) as clicks, count(*) as ad_rows
  from v_ads a
  where a.client_id = p_client
  group by 1,2,3
), lead_asset as (
  select distinct on (e.client_id, e.contact_id)
         e.client_id, e.contact_id,
         coalesce(nullif(btrim(case when p_kind = 'ad' then e.ad else e.ad_set end), ''),
                  case when coalesce(e.attr_source, e.source) = 'Paid Ads' then '(unsplit)' end) as asset
  from attributed e
  where e.event_type = 'lead' and e.contact_id is not null
    and (nullif(btrim(case when p_kind = 'ad' then e.ad else e.ad_set end), '') is not null
         or coalesce(e.attr_source, e.source) = 'Paid Ads')
  order by e.client_id, e.contact_id, e.event_date
), leads as (
  select e.client_id, e.attr_round_id as round_id,
         coalesce(nullif(btrim(case when p_kind = 'ad' then e.ad else e.ad_set end), ''),
                  case when coalesce(e.attr_source, e.source) = 'Paid Ads' then '(unsplit)' end) as asset,
         count(*)::bigint as leads
  from attributed e where e.event_type = 'lead'
    and (nullif(btrim(case when p_kind = 'ad' then e.ad else e.ad_set end), '') is not null
         or coalesce(e.attr_source, e.source) = 'Paid Ads')
  group by 1,2,3
), attendance as (
  select e.client_id, e.attr_round_id as round_id,
         la.asset,
         count(*)::bigint as attendance
  from attributed e join lead_asset la
    on la.client_id=e.client_id and la.contact_id=e.contact_id
  where e.event_type = 'attendance'
  group by 1,2,3
), sales as (
  select e.client_id, coalesce(e.lead_round_id, e.attr_round_id, e.round_id) as round_id,
         la.asset,
         count(*) filter (where e.product = 'preview') as prev_buy,
         count(*) filter (where e.product = 'middle') as mid_buy,
         sum(e.amount - coalesce(e.refund_amount, 0)) filter (where e.product = 'preview') as prev_rev,
         sum(e.amount - coalesce(e.refund_amount, 0)) filter (where e.product = 'middle') as mid_rev,
         count(*) filter (where e.product = 'preview' and coalesce(e.attr_source, e.source) = 'Paid Ads') as paid_prev_buy,
         sum(e.amount - coalesce(e.refund_amount, 0)) filter (where e.product = 'preview' and coalesce(e.attr_source, e.source) = 'Paid Ads') as paid_prev_rev,
         sum(e.amount - coalesce(e.refund_amount, 0)) filter (where e.product = 'middle' and coalesce(e.attr_source, e.source) = 'Paid Ads') as paid_mid_rev
  from attributed e join lead_asset la
    on la.client_id=e.client_id and la.contact_id=e.contact_id
  where e.event_type = 'sale'
  group by 1,2,3
), cells as (
  select client_id, round_id, asset from ads union
  select client_id, round_id, asset from leads union
  select client_id, round_id, asset from attendance union
  select client_id, round_id, asset from sales
), grouped as (
  select c.client_id, c.round_id, c.asset, r.start_date,
         a.spend, a.impressions, a.clicks, a.ad_rows,
         l.leads, t.attendance, s.prev_buy, s.mid_buy, s.prev_rev, s.mid_rev,
         s.paid_prev_buy, s.paid_prev_rev, s.paid_mid_rev
  from cells c join v_rounds r on r.client_id = c.client_id and r.round_id = c.round_id
  left join ads a on a.client_id=c.client_id and a.round_id=c.round_id and a.asset=c.asset
  left join leads l on l.client_id=c.client_id and l.round_id=c.round_id and l.asset=c.asset
  left join attendance t on t.client_id=c.client_id and t.round_id=c.round_id and t.asset=c.asset
  left join sales s on s.client_id=c.client_id and s.round_id=c.round_id and s.asset=c.asset
), rolled as (
  select client_id, asset, case when p_by_round then round_id else null end as round_id,
         min(start_date) as start_date, sum(spend) as spend, sum(impressions) as impressions,
         sum(clicks) as clicks, sum(ad_rows) as ad_rows, sum(leads)::bigint as leads,
         sum(attendance)::bigint as attendance, sum(prev_buy) as prev_buy,
         sum(mid_buy) as mid_buy, sum(prev_rev) as prev_rev, sum(mid_rev) as mid_rev,
         sum(paid_prev_buy) as paid_prev_buy, sum(paid_prev_rev) as paid_prev_rev,
         sum(paid_mid_rev) as paid_mid_rev
  from grouped group by 1,2,3
)
select x.client_id,
  case when p_by_round then x.asset || '·' || x.round_id else x.asset end,
  case when p_by_round then x.round_id else x.asset end,
  case when p_by_round then to_char(x.start_date, 'Mon DD') else null end,
  case when p_by_round then x.asset else null end,
  case when p_by_round then case when x.asset='(unsplit)' then 'Unsplit spend' else x.asset end else null end,
  case when p_by_round and x.asset='(unsplit)' then
    case when p_kind='ad' then 'paid, no ad recorded' else 'paid, no ad set recorded' end
  else null end,
  x.start_date,
  fo_paid_returns(fo_metrics(x.ad_rows > 0, x.spend, null::bigint,
    x.impressions::bigint, x.clicks::bigint,
    coalesce(x.leads,0), coalesce(x.attendance,0),
    case when seen.client_id is not null then coalesce(x.prev_buy,0) end,
    case when seen.client_id is not null then coalesce(x.mid_buy,0) end,
    case when seen.client_id is not null then coalesce(x.prev_rev,0) end,
    case when seen.client_id is not null then coalesce(x.mid_rev,0) end,
    prices.preview_price, prices.middle_price),
    case when seen.client_id is not null then coalesce(x.paid_prev_buy,0)::bigint end,
    case when seen.client_id is not null then coalesce(x.paid_prev_rev,0) end,
    case when seen.client_id is not null then coalesce(x.paid_mid_rev,0) end),
  row_number() over (partition by x.client_id, case when p_by_round then x.asset end order by x.start_date, x.asset)::int
from rolled x
left join v_sales_seen seen on seen.client_id=x.client_id
left join v_client_prices prices on prices.client_id=x.client_id;
$$;

revoke all on function fo_investigation_asset_metrics(text, text, boolean) from public, anon, authenticated;

create or replace function fo_investigation_asset_cut(
  p_client text, p_kind text, p_by_round boolean,
  p_product text default null, p_channel text default null,
  p_from date default null, p_to date default null,
  p_country text default null, p_source text default null,
  p_periods text default null, p_audience text default null,
  p_attribution text default 'entry'
) returns setof jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_view text := case when p_kind = 'ad' then
                  case when p_by_round then 'v_metrics_by_ad_round' else 'v_metrics_by_ad' end
                else
                  case when p_by_round then 'v_metrics_by_adset_round' else 'v_metrics_by_adset' end
                end;
  v_extras jsonb;
  v_row jsonb;
  t record;
begin
  if p_kind not in ('ad', 'adset') then
    raise exception 'fo_investigation_asset_cut: unsupported asset kind %', p_kind;
  end if;
  perform set_config('funnel.product', coalesce(p_product,''), true);
  perform set_config('funnel.channel', coalesce(p_channel,''), true);
  perform set_config('funnel.country', coalesce(p_country,''), true);
  perform set_config('funnel.source', coalesce(p_source,''), true);
  perform set_config('funnel.periods', coalesce(p_periods,''), true);
  perform set_config('funnel.from', coalesce(p_from::text,''), true);
  perform set_config('funnel.to', coalesce(p_to::text,''), true);
  perform set_config('funnel.audience', coalesce(p_audience,''), true);
  perform set_config('funnel.attribution', coalesce(p_attribution,'entry'), true);
  v_extras := fo_stage_extras(v_view, p_client);

  for t in
    select * from fo_investigation_asset_metrics(p_client, p_kind, p_by_round)
    order by case when p_by_round then group_key end, start_date, ord
  loop
    v_row := to_jsonb(t);
    if p_source is not null and not fo_source_keeps_spend() then
      v_row := jsonb_set(v_row, '{m}', fo_source_blind(v_row->'m'));
    end if;
    if v_extras <> '{}'::jsonb then
      v_row := fo_merge_stage(v_row, v_extras, t.cut_key);
    end if;
    return next v_row;
  end loop;
end;
$$;

revoke all on function fo_investigation_asset_cut(text, text, boolean, text, text, date, date, text, text, text, text, text) from public;
grant execute on function fo_investigation_asset_cut(text, text, boolean, text, text, date, date, text, text, text, text, text) to anon, authenticated;

notify pgrst, 'reload schema';

commit;
