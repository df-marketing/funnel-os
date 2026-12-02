/**
 * META INSIGHTS → ads_performance ROWS.
 *
 * The whole of the "Pull now" translation, as pure functions. No fetch, no
 * database, no environment — a Graph response goes in and rows come out, so the
 * traps below are testable without a token and without touching a live account.
 *
 * Delivery's four fixed measurements remain fixed columns. Client-declared Meta
 * actions are written separately to `measures`; this keeps Meta-attributed
 * conversions distinct from CRM and payment events while allowing a journey to
 * display the measurements it explicitly configured.
 *
 * See BRIEF-meta-pull-now-funnel-os.md. The section that matters most is 4a: the
 * campaign string is not a label, it is three facts. The round comes from it,
 * the country comes from its DF_XX_ prefix, and the landing page comes from its
 * LP token — none of them stored, all re-derived on every read. So a campaign
 * name written even slightly differently from the CSV does not merely land in
 * the wrong round; it lands in the wrong country and the wrong landing-page arm
 * at the same time, and the totals stay right while it happens.
 */

/** One row of `level=ad` insights, as Meta sends it. Everything is a string. */
export type MetaAdRow = {
  date_start?: string;
  date_stop?: string;
  campaign_name?: string;
  adset_name?: string;
  ad_name?: string;
  ad_id?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  inline_link_clicks?: string;
  actions?: Array<{ action_type?: string; value?: string }>;
  account_currency?: string;
};

/** One row of `level=campaign` insights. Reach only — see below. */
export type MetaCampaignRow = {
  date_start?: string;
  campaign_name?: string;
  reach?: string;
};

/** What the pipeline stores. `null` is not `0` and the difference survives. */
export type AdRow = {
  round_id: string;
  date: string;
  campaign: string | null;
  ad_set: string | null;
  ad: string | null;
  /** Meta's id for this ad. Null on a campaign-level row, which has no ad. */
  ad_id: string | null;
  spend: number | null;
  impressions: number | null;
  reach: number | null;
  clicks: number | null;
  channel: string;
  /** Client-declared Meta actions only. An absent action remains absent. */
  measures: Record<string, number>;
};

/** One configured journey measurement and the Meta action names that may supply it. */
export type MetaActionMeasure = {
  metric: string;
  actionRefs: string[];
};

export type MetaConversionDefinition = { id?: string; name?: string };

export type Skipped = {
  campaign: string | null;
  date: string | null;
  reason: string;
  /**
   * What the refused row was worth. A count says how many rows were declined;
   * only the money says whether declining them mattered. 27 rows is a shrug;
   * 27 rows carrying real spend that is counted nowhere is a decision for
   * somebody.
   */
  spend?: number | null;
};

/**
 * A NUMBER META DID NOT SEND IS NOT A ZERO.
 *
 * Trap 5.6, and the app's standing rule. Meta omits null fields entirely, so an
 * absent key and a "0" are different facts and only one of them was measured.
 * `ads_performance` columns default to 0, which would quietly turn the first
 * into the second, so every field is resolved here and written explicitly.
 */
export const num = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * WHICH CLICK.
 *
 * Three click metrics, none interchangeable (trap 5.7). Funnel OS's loaded
 * history uses Meta's LINK clicks throughout — deliberately, because a CTR is
 * only comparable between a June audience and an August one if it is the same
 * measurement both times. AcqOS's pushed schema declares `outbound_click` for
 * the same stage, and the two differ by a lot on engagement-heavy creative.
 *
 * Default is `link`, matching the reconciled data. Changing it restates every
 * CTR and CPC already reported, so it is a decision and not a default — hence
 * an argument rather than a constant.
 */
export type ClickKind = "link" | "outbound" | "all";

export const clicksFrom = (r: MetaAdRow, kind: ClickKind): number | null => {
  if (kind === "all") return num(r.clicks);
  if (kind === "link") return num(r.inline_link_clicks);
  // outbound_clicks is NOT a top-level field — it lives inside `actions`
  const hit = (r.actions ?? []).find((a) => a.action_type === "outbound_click");
  return num(hit?.value);
};

const actionKey = (value: string | null | undefined): string =>
  String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Meta prefixes standard and custom actions in several ways. An exact action
 * identifier (normally supplied by source_ref) always wins; friendly aliases
 * may match a known suffix, but two aliases are never summed because Meta can
 * report the same conversion in overlapping action families.
 */
const actionKeys = (actionType: string): string[] => {
  const raw = actionKey(actionType);
  const pieces = actionType.toLowerCase().split(/[._:/-]+/).filter(Boolean);
  const suffixes = pieces.map((_, index) => actionKey(pieces.slice(index).join("_")));
  return [...new Set([raw, ...suffixes].filter(Boolean))];
};

/**
 * Meta reports custom actions by numeric id, not by the name users see in Ads
 * Manager. Add those exact identifiers to a configured metric when its declared
 * name/alias matches the custom conversion name. Exact names win over suffix
 * matches; a differently named conversion must be supplied explicitly through
 * source_ref rather than guessed.
 */
export function withCustomConversionRefs(
  configured: MetaActionMeasure[],
  conversions: MetaConversionDefinition[],
): MetaActionMeasure[] {
  return configured.map((measure) => {
    const refs = new Set(measure.actionRefs.map(actionKey).filter(Boolean));
    const ids = conversions.flatMap((conversion) => {
      const id = String(conversion.id ?? "").trim();
      const name = actionKey(conversion.name);
      return id && name && refs.has(name)
        ? [`offsite_conversion.custom.${id}`, id]
        : [];
    });
    return { ...measure, actionRefs: [...ids, ...measure.actionRefs] };
  });
}

export function measuresFrom(
  actions: MetaAdRow["actions"],
  configured: MetaActionMeasure[],
): Record<string, number> {
  const available = (actions ?? []).flatMap((action) => {
    const value = num(action.value);
    const actionType = String(action.action_type ?? "").trim();
    return value === null || !actionType ? [] : [{ value, keys: actionKeys(actionType) }];
  });

  return Object.fromEntries(configured.flatMap(({ metric, actionRefs }) => {
    for (const ref of actionRefs) {
      const wanted = actionKey(ref);
      if (!wanted) continue;
      const exact = available.find((action) => action.keys[0] === wanted);
      if (exact) return [[metric, exact.value]];
      const suffix = available.find((action) => action.keys.slice(1).includes(wanted));
      if (suffix) return [[metric, suffix.value]];
    }
    return [];
  }));
}

/**
 * A day, as the ad account reckons it.
 *
 * `date_start` on a `time_increment=1` row is already the account's local day,
 * which is what the pipeline buckets by. It is NOT a UTC instant and must never
 * be parsed as one — appending Z to it shifts a Singapore account by eight
 * hours and moves rows across day boundaries.
 */
export const dayOf = (r: { date_start?: string }): string | null =>
  /^\d{4}-\d{2}-\d{2}$/.test(r.date_start ?? "") ? r.date_start! : null;

/** Trim to null. A blank ad set is not the same as an absent one downstream. */
const text = (v: string | null | undefined): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

export type Round = {
  round_id: string; code?: string | null; market?: string | null;
  start_date?: string | null; end_date?: string | null;
};

const marketOf = (campaign: string | null) =>
  /^df-([a-z]{2})-/.exec(String(campaign ?? "").toLowerCase().replace(/_/g, "-"))?.[1]?.toUpperCase() ?? null;

/**
 * WHICH ROUND A DAY OF SPEND BELONGS TO.
 *
 * The date first, and the campaign name only when no round's window contains
 * it. Exactly the rule lib/import/pipeline.ts applies to a dropped ads file —
 * copied deliberately, because a pulled row and a dropped file disagreeing about
 * this is a number counted twice.
 *
 * Getting it the other way round is not academic. DF_SG_Preview_Sprint1_0726_01_AI_LP
 * kept spending after round 0726-01 closed, so $596.99 of it falls inside
 * 0726-02's window and the CSV filed it there — under 0726-02, with a campaign
 * naming 0726-01. Matching on the name instead would have moved that money into
 * 0726-01, where $1,148.99 of the same campaign already sits, and counted the
 * same spend twice across two rounds. The account total would have risen and
 * both rounds would have been wrong.
 *
 * The spend belongs to the round it was spent during. What the campaign is
 * called is what somebody typed when they made it.
 */
export const roundOf = (
  campaign: string | null,
  rounds: Round[],
  date?: string | null,
): string | null => {
  const market = marketOf(campaign);
  // During the additive migration older callers/fixtures have no market yet.
  // A matching scoped set wins; only its absence falls back to the legacy set.
  const sameMarket = market ? rounds.filter((r) => r.market?.toUpperCase() === market) : [];
  const scoped = sameMarket.length ? sameMarket : rounds;
  if (date) {
    const inWindow = scoped.find(
      (r) => r.start_date && r.end_date && r.start_date <= date && date <= r.end_date,
    );
    if (inWindow) return inWindow.round_id;
  }
  // No round's window holds this day — what a period-level export looks like.
  // The campaign name then carries the round, and using it is not a fallback so
  // much as the only thing left that knows.
  if (!campaign) return null;
  const hay = campaign.toLowerCase().replace(/_/g, "-");
  return (
    [...scoped]
      .sort((a, b) => (b.code ?? b.round_id).length - (a.code ?? a.round_id).length)
      .find((r) => hay.includes((r.code ?? r.round_id).toLowerCase().replace(/_/g, "-")))?.round_id ?? null
  );
};

/**
 * A ROW THAT MEASURED NOTHING IS NOT A MEASUREMENT.
 *
 * The API returns a row for every ad on every day it was live, including the
 * days it spent nothing and was shown to nobody. Meta's own UI export drops
 * those, so the reconciled history does not have them — 9-13 July returns 147
 * rows from the API against the CSV's 144, and the three extra are all zeroes.
 *
 * Writing them moves no number: nought spend, nought impressions, nought clicks.
 * What it does move is the SHAPE of the tabs. A creative or an audience that did
 * nothing that day would appear as a column of zeroes on the Creatives and
 * Targeting tabs, where the loaded data has no column at all — and a zero there
 * reads as "we ran this and it failed" rather than "this did not run".
 *
 * So they are skipped and counted, never silently dropped. A row with no spend
 * but some impressions is a real measurement and is kept: only all-nothing rows
 * go.
 */
const measuredNothing = (r: AdRow): boolean =>
  !r.spend && !r.impressions && !r.clicks &&
  !Object.values(r.measures).some((value) => value !== 0);

export type Translation = { rows: AdRow[]; skipped: Skipped[] };

/**
 * AD-LEVEL ROWS.
 *
 * `reach` is deliberately left null on every one of these. Reach counts distinct
 * people and does not sum (0016) — six ad sets of one campaign summed to 20,665
 * against the campaign's own 11,380, an 82% overstatement that drags Frequency
 * with it. A per-ad reach is a number that must never be added up, so it is not
 * written at all, and the campaign-level pass supplies the one figure that may be
 * read.
 *
 * A campaign matching no round is REFUSED and named. It is not guessed into a
 * round and not silently dropped: "3 campaigns had no round" is the most useful
 * thing this feature can say, and silence about it reads as success. It doubles
 * as the provenance rule — a campaign nobody mapped is a campaign nobody asked
 * this to manage.
 */
export function toAdRows(
  rows: MetaAdRow[],
  rounds: Round[],
  clicks: ClickKind = "link",
  actionMeasures: MetaActionMeasure[] = [],
): Translation {
  const out: AdRow[] = [];
  const skipped: Skipped[] = [];

  for (const r of rows) {
    const campaign = text(r.campaign_name);
    const date = dayOf(r);
    if (!date) {
      skipped.push({ campaign, date: null, reason: "no_date_on_row" });
      continue;
    }
    const round_id = roundOf(campaign, rounds, date);
    if (!round_id) {
      skipped.push({ campaign, date, reason: "no_round_for_campaign", spend: num(r.spend) });
      continue;
    }
    const row: AdRow = {
      round_id,
      date,
      campaign,
      ad_set: text(r.adset_name),
      ad: text(r.ad_name),
      ad_id: text(r.ad_id),
      spend: num(r.spend),
      impressions: num(r.impressions),
      reach: null, // 0016 — never per ad
      clicks: clicksFrom(r, clicks),
      channel: "meta",
      measures: measuresFrom(r.actions, actionMeasures),
    };
    if (measuredNothing(row)) {
      skipped.push({ campaign, date, reason: "measured_nothing" });
      continue;
    }
    out.push(row);
  }
  return { rows: out, skipped };
}

/**
 * CAMPAIGN-LEVEL REACH.
 *
 * Written with `ad_set` and `ad` null, which is exactly what 0016's rule keys
 * on: `coalesce(sum(reach) filter (where ad_set is null), sum(reach))`. A row
 * naming no ad set is a coarser, already-deduplicated measurement and wins.
 *
 * Spend, impressions and clicks are null here — they are counted at ad level and
 * writing them twice would double every one of them.
 *
 * 0016 also records what this cannot fix: when two campaigns run in one round
 * their reach rows overlap and cannot be added either. 0526-03's two campaigns
 * report 7,902 and 4,863 against a true 10,131. A round with several campaigns
 * still over-counts reach, and the screen says so rather than pretending.
 */
export function toReachRows(rows: MetaCampaignRow[], rounds: Round[]): Translation {
  const out: AdRow[] = [];
  const skipped: Skipped[] = [];

  for (const r of rows) {
    const campaign = text(r.campaign_name);
    const date = dayOf(r);
    if (!date) {
      skipped.push({ campaign, date: null, reason: "no_date_on_row" });
      continue;
    }
    const round_id = roundOf(campaign, rounds, date);
    if (!round_id) {
      // A campaign-level row carries reach, not spend; the money for these days
      // is counted on the ad rows, which are refused separately and carry it.
      skipped.push({ campaign, date, reason: "no_round_for_campaign" });
      continue;
    }
    out.push({
      round_id, date, campaign,
      ad_set: null, ad: null, ad_id: null,
      spend: null, impressions: null,
      reach: num(r.reach),
      clicks: null,
      channel: "meta",
      measures: {},
    });
  }
  return { rows: out, skipped };
}

/**
 * The pipeline's ads dedupe key, character for character.
 *
 * Reusing it is what makes the deliberately overlapping window of trap 5.1 free:
 * pull the same day twice and the second write is a no-op. Pressing the button
 * five times must leave the database exactly as pressing it once did.
 */
export const adKey = (r: Pick<AdRow, "round_id" | "date" | "campaign" | "ad_set" | "ad">) =>
  [r.round_id, r.date, r.campaign ?? "", r.ad_set ?? "", r.ad ?? ""].join("|");

/** Rows this pull would add, given what the round already holds. */
export function newRows(rows: AdRow[], existing: Iterable<string>): AdRow[] {
  const seen = new Set(existing);
  const out: AdRow[] = [];
  for (const r of rows) {
    const k = adKey(r);
    if (seen.has(k)) continue;
    seen.add(k); // a pull that repeats a row within itself adds it once
    out.push(r);
  }
  return out;
}

/**
 * REACH IS THE ONE NUMBER A PULL MUST NOT MERGE.
 *
 * 0016's rule reads the coarsest measurement available:
 *
 *     coalesce(sum(reach) filter (where ad_set is null), sum(reach))
 *
 * It SUMS every ad_set-null row for the round. That is right when there is one
 * of them and wrong when there are two, because reach counts distinct people and
 * two rows covering the same people cannot be added.
 *
 * The loaded history already carries exactly one such row per round — the CSV's
 * `ALL CAMPAIGNS 0726-02`, holding 48,287. A campaign-level pull would add a
 * SECOND, under the campaign's real name, and 0726-02's reach would go from
 * 48,287 to roughly double it. Frequency, which is impressions over reach, would
 * halve at the same time. Both numbers are reported and both would be wrong,
 * with the spend beside them still perfectly correct.
 *
 * So a reach row is written only where the round-day has no coarse row yet. A
 * round the CSV has already measured keeps the measurement it has; a round
 * nobody has measured gets one. Nothing is ever added to an existing reach.
 *
 * The withheld rows are returned rather than dropped — "12 reach rows withheld,
 * already measured" is a fact about the pull, and silence about it is how a
 * pull that quietly did nothing reads as one that worked.
 */
/**
 * Keyed on the ROUND, not the round-day.
 *
 * The first version of this keyed on both, and the dry run showed why that is
 * wrong: 0726-02 carries ONE coarse row, dated 2026-07-09, holding 48,287 for
 * the whole round. Guarding per day left 10, 11, 12 and 13 July unguarded, and
 * 0016 sums every ad_set-null row in the round — so four more would have been
 * added to a figure that already covered them.
 *
 * A round is measured or it is not.
 */
export const coarseKey = (round_id: string, _date?: string) => round_id;

export function splitReach(
  rows: AdRow[],
  existingCoarse: Iterable<string>,
): { write: AdRow[]; withheld: Skipped[] } {
  const measured = new Set(existingCoarse);
  const write: AdRow[] = [];
  const withheld: Skipped[] = [];
  for (const r of rows) {
    if (measured.has(coarseKey(r.round_id))) {
      withheld.push({ campaign: r.campaign, date: r.date, reason: "reach_already_measured" });
      continue;
    }
    // A round-day gets ONE reach row even when several campaigns ran in it:
    // adding two campaigns' reach over-counts the people in both. The first is
    // taken and the rest are named, which is the same refusal 0016 documents.
    // One reach row per ROUND: a second, on any day, would be summed into it.
    measured.add(coarseKey(r.round_id));
    write.push(r);
  }
  return { write, withheld };
}

/**
 * THE TOKEN IS IN THE PAGINATION URL.
 *
 * `paging.next` carries the access token in its query string. AcqOS leaked a
 * live one this way and was still rotating it when the brief was written.
 * Nothing derived from a Graph URL reaches a log, an error or a response body
 * without going through here first.
 */
export const scrub = (s: string): string =>
  s.replace(/access_token=[^&\s"']+/gi, "access_token=REDACTED");
