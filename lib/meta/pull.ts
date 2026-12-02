import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAll } from "@/lib/supabase/admin";
import {
  fetchAdRows, fetchCustomConversions, fetchReachRows, metaToken, MetaError,
} from "./graph";
import {
  toAdRows, toReachRows, adKey, newRows, splitReach, coarseKey,
  withCustomConversionRefs,
  type AdRow, type ClickKind, type MetaActionMeasure, type Skipped,
} from "./insights";

/**
 * ONE PULL, TWO DOORS.
 *
 * The button in the Import tab and the shared-key route both land here, so they
 * cannot drift into disagreeing about what a pull does. The doors differ only in
 * who is allowed through them.
 */

export type PullResult = {
  ok: true;
  committed: boolean;
  window: { since: string; until: string };
  account: string;
  clicks: ClickKind;
  fetched: { ad: number; reach: number };
  wouldWrite: number;
  alreadyHad: number;
  written?: number;
  batch?: string;
  rounds: string[];
  skipped: Skipped[];
  reachWithheld: number;
  skippedSpend: number;
  anyFailed: boolean;
  failures: string[];
};

export type PullFailure = { ok: false; error: string; note?: string; status: number };

type JourneyMetric = {
  metric: string;
  metric_key: string;
  label: string;
  aliases: string[] | null;
  client_id: string | null;
  is_core: boolean;
};

type JourneyStage = {
  stage_metric: string;
  stage_slug: string;
  stage_name: string;
  source_ref: string | null;
};

/**
 * Build the Meta action vocabulary from this client's active journey. Client
 * declarations override global declarations of the same metric. source_ref is
 * first because it can hold Meta's exact action_type/custom-conversion id;
 * labels and aliases are safe fallbacks for named standard events.
 */
async function metaActionMeasures(
  db: SupabaseClient,
  clientId: string,
): Promise<{ measures: MetaActionMeasure[]; error?: string }> {
  const [metricResult, stageResult] = await Promise.all([
    db.from("journey_metrics")
      .select("metric,metric_key,label,aliases,client_id,is_core")
      .eq("source", "ads"),
    db.from("client_journey_config")
      .select("stage_metric,stage_slug,stage_name,source_ref")
      .eq("client_id", clientId),
  ]);
  if (metricResult.error || stageResult.error) {
    return { measures: [], error: "meta_mapping_lookup_failed" };
  }

  const declared = new Map<string, JourneyMetric>();
  for (const metric of (metricResult.data ?? []) as JourneyMetric[]) {
    if (metric.client_id === null) declared.set(metric.metric, metric);
  }
  for (const metric of (metricResult.data ?? []) as JourneyMetric[]) {
    if (metric.client_id === clientId) declared.set(metric.metric, metric);
  }

  const stages = (stageResult.data ?? []) as JourneyStage[];
  const byMetric = new Map<string, JourneyStage[]>();
  for (const stage of stages) {
    byMetric.set(stage.stage_metric, [...(byMetric.get(stage.stage_metric) ?? []), stage]);
  }

  const unique = (values: Array<string | null | undefined>) =>
    [...new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean))];

  return {
    measures: [...byMetric].flatMap(([metricName, metricStages]) => {
      const metric = declared.get(metricName);
      if (!metric || metric.is_core) return [];
      return [{
        metric: metric.metric,
        actionRefs: unique([
          ...metricStages.map((stage) => stage.source_ref),
          metric.metric_key,
          metric.metric,
          metric.label,
          ...(metric.aliases ?? []),
          ...metricStages.map((stage) => stage.stage_slug),
          ...metricStages.map((stage) => stage.stage_name),
        ]),
      }];
    }),
  };
}

export async function runPull(
  db: SupabaseClient,
  opts: { clientId: string; since: string; until: string; commit?: boolean; clicks?: ClickKind },
): Promise<PullResult | PullFailure> {
  const token = metaToken();
  if (!token) return { ok: false, error: "no_meta_token", status: 503 };

  const flags = await db
    .from("client_flags").select("meta_ad_account_id")
    .eq("client_id", opts.clientId).maybeSingle();
  if (flags.error) return { ok: false, error: "client_lookup_failed", status: 502 };

  const account = (flags.data as { meta_ad_account_id?: string | null } | null)?.meta_ad_account_id;
  if (!account) {
    return {
      ok: false, error: "no_meta_ad_account", status: 400,
      note: `No Meta ad account is recorded for ${opts.clientId}. Set client_flags.meta_ad_account_id.`,
    };
  }

  // The round comes from the spend date first — see insights.ts roundOf.
  const rounds = await fetchAll<{ round_id: string; code: string | null; market: string | null; start_date: string; end_date: string }>(
    db, "rounds", "round_id, code, market, start_date, end_date", (q) => q.eq("client_id", opts.clientId));

  const actionConfig = await metaActionMeasures(db, opts.clientId);
  if (actionConfig.error) {
    return { ok: false, error: actionConfig.error, status: 502 };
  }

  const clicks: ClickKind = opts.clicks ?? "link";
  const skipped: Skipped[] = [];
  let ads: AdRow[] = [];
  let reach: AdRow[] = [];
  const failures: string[] = [];
  let insightFailures = 0;
  let actionMeasures = actionConfig.measures;

  // Custom actions in Insights are numeric ids. Resolve the account's names
  // once per pull; failure is reported but must not discard delivery metrics.
  if (actionMeasures.length) {
    try {
      const conversions = await fetchCustomConversions(account, token);
      actionMeasures = withCustomConversionRefs(actionMeasures, conversions);
    } catch (error) {
      failures.push(error instanceof MetaError
        ? `custom conversions: ${error.code} — ${error.message}`
        : "custom conversions: fetch failed");
    }
  }
  // What Meta actually returned, before anything of ours refused any of it.
  // Counting the survivors here reported "Meta returned nothing" for a window
  // where it returned 27 rows and we declined all 27 — which reads as an empty
  // ad account rather than as a refusal, and sends the reader to the wrong place.
  const raw = { ad: 0, reach: 0 };

  // Isolated: reach failing must not lose the spend, and the other way round.
  try {
    const got = await fetchAdRows(account, token, opts.since, opts.until);
    raw.ad = got.length;
    const t = toAdRows(got, rounds, clicks, actionMeasures);
    ads = t.rows; skipped.push(...t.skipped);
  } catch (e) {
    // The code alone ("graph_error") names nothing anyone can act on. The
    // message is already scrubbed of the access token by MetaError.
    failures.push(e instanceof MetaError ? `ad: ${e.code} — ${e.message}` : "ad: fetch failed");
    insightFailures++;
  }
  try {
    const got = await fetchReachRows(account, token, opts.since, opts.until);
    raw.reach = got.length;
    const t = toReachRows(got, rounds);
    reach = t.rows; skipped.push(...t.skipped);
  } catch (e) {
    failures.push(e instanceof MetaError ? `reach: ${e.code} — ${e.message}` : "reach: fetch failed");
    insightFailures++;
  }
  if (insightFailures === 2) return { ok: false, error: "all_pulls_failed", status: 502 };

  const roundIds = [...new Set([...ads, ...reach].map((r) => r.round_id))];
  const fresh: AdRow[] = [];
  let reachWithheld: Skipped[] = [];
  // What this pull would have written if nothing were already there.
  let intended = 0;
  if (roundIds.length) {
    const existing = await fetchAll<{
      round_id: string; date: string; campaign: string | null;
      ad_set: string | null; ad: string | null; reach: number | null;
    }>(db, "ads_performance", "round_id, date, campaign, ad_set, ad, reach",
       (q) => q.in("round_id", roundIds));

    // 0016 sums every ad_set-null row in a ROUND, so one coarse row is the most
    // a round may have. A second would be added to a figure already covering it.
    const measured = existing
      .filter((r) => !r.ad_set && r.reach !== null)
      .map((r) => coarseKey(r.round_id));
    const split = splitReach(reach, measured);
    reachWithheld = split.withheld;
    const wanted = [...ads, ...split.write];
    intended = wanted.length;
    fresh.push(...newRows(wanted, existing.map(adKey)));
  }

  const base: PullResult = {
    ok: true,
    committed: false,
    window: { since: opts.since, until: opts.until },
    account, clicks,
    fetched: raw,
    wouldWrite: fresh.length,
    /*
     * Rows we MEANT to write and did not have to, because the same key was
     * already there. Not "everything fetched minus everything written" — that
     * counted the withheld reach rows a second time, under a label saying we
     * already had them. On a brand-new empty round it read "3 already had,
     * unchanged" beside "3 reach rows held back", which are the same three rows
     * described two different ways, one of them untrue.
     */
    alreadyHad: intended - fresh.length,
    rounds: [...new Set(fresh.map((r) => r.round_id))].sort(),
    skipped,
    reachWithheld: reachWithheld.length,
    // The money behind the refusals, so "27 rows refused" can be weighed.
    skippedSpend: Math.round(
      skipped.reduce((t, x) => t + (x.spend ?? 0), 0) * 100) / 100,
    anyFailed: failures.length > 0,
    failures,
  };

  if (!opts.commit) return base;
  if (!fresh.length) return { ...base, committed: true, written: 0 };

  /*
   * THE BATCH ROW COMES FIRST.
   *
   * ads_performance.import_batch_id is a foreign key to import_batches. Minting
   * a UUID and writing rows against it violates that constraint and every
   * commit fails — which is exactly what happened the first time anyone pressed
   * the button.
   *
   * It is also the right thing on its own terms: a pull IS an import, and the
   * Import tab reads coverage, row counts and staleness off this table. A pull
   * that skipped it would be a second, invisible way for numbers to arrive, and
   * the header above would go on reporting the last CSV as the newest thing
   * this client has.
   */
  const opened = await db.from("import_batches").insert({
    source: "ads",
    client_id: opts.clientId,
    coverage_start: opts.since,
    coverage_end: opts.until,
    row_count: fresh.length,
  }).select("batch_id").single();

  if (opened.error || !opened.data) {
    return { ok: false, error: "batch_open_failed",
             note: opened.error?.code ? `database said ${opened.error.code}` : undefined,
             status: 502 };
  }
  const batch = (opened.data as { batch_id: string }).batch_id;

  const { error } = await db.from("ads_performance")
    .insert(fresh.map((r) => ({ ...r, import_batch_id: batch })));
  if (error) {
    // The batch is left behind deliberately: a row saying an import was
    // attempted and wrote nothing is a truer record than no row at all.
    // The CODE is not row data, and without it this is undiagnosable.
    return { ok: false, error: "write_failed",
             note: error.code ? `database said ${error.code}` : undefined, status: 502 };
  }

  return { ...base, committed: true, written: fresh.length, batch };
}
