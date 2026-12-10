import { unstable_cache } from "next/cache";
import { createReadClient, FUNNEL_TAG } from "@/lib/supabase/read";
import { reportingScope, type Cut, type FilterKey } from "./data";

export const INVESTIGATION_DIMENSIONS = [
  { key: "round", label: "Rounds", view: "v_metrics_by_round", trendView: "v_metrics_by_round" },
  { key: "audience", label: "Targeting / audience", view: "v_metrics_by_adset", trendView: "v_metrics_by_adset_round" },
  { key: "creative", label: "Creative / ad", view: "v_metrics_by_ad", trendView: "v_metrics_by_ad_round" },
  { key: "landing", label: "Landing page", view: "v_metrics_by_lp", trendView: "v_metrics_by_lp_round" },
  { key: "variant", label: "Class / journey variant", view: "v_metrics_by_variant", trendView: "v_metrics_by_variant_round" },
  { key: "source", label: "Source", view: "v_metrics_by_source", trendView: "v_metrics_by_round_source" },
] as const;

export type InvestigationDimension = {
  key: typeof INVESTIGATION_DIMENSIONS[number]["key"];
  label: string;
  cuts: Cut[];
  error: string | null;
};

type InvestigationExtraCut = Cut & { dimension: InvestigationDimension["key"] };

/**
 * Custom journey metrics are stored outside the fixed metric spine. The main
 * reporting cuts already merge them, but investigation cuts need the same
 * values at their actual contributor grain (round, audience, creative, page,
 * variant and source). Keep that merge explicit so a missing migration falls
 * back to the established core metrics instead of blanking the whole screen.
 */
export function mergeInvestigationExtraCuts(
  dimensions: InvestigationDimension[],
  extras: InvestigationExtraCut[],
): InvestigationDimension[] {
  const extrasByDimension = new Map<InvestigationDimension["key"], InvestigationExtraCut[]>();
  for (const extra of extras) {
    const rows = extrasByDimension.get(extra.dimension) ?? [];
    rows.push(extra);
    extrasByDimension.set(extra.dimension, rows);
  }

  return dimensions.map((dimension) => {
    const dimensionExtras = extrasByDimension.get(dimension.key) ?? [];
    const merged = new Map(dimension.cuts.map((cut) => [cut.cut_key, cut]));
    for (const extra of dimensionExtras) {
      const current = merged.get(extra.cut_key);
      merged.set(extra.cut_key, current
        ? { ...current, m: { ...current.m, ...extra.m } }
        : { ...extra });
    }
    return {
      ...dimension,
      cuts: [...merged.values()],
      // A failed core read must not hide a successfully measured custom-stage
      // breakdown. Keep the error only when neither source produced rows.
      error: dimensionExtras.length ? null : dimension.error,
    };
  });
}

const readDimension = (
  db: ReturnType<typeof createReadClient>,
  clientId: string,
  filter: FilterKey,
  dimension: typeof INVESTIGATION_DIMENSIONS[number],
  byRound: boolean,
) => {
  const scope = reportingScope(clientId, filter);
  if (dimension.key === "audience" || dimension.key === "creative") {
    const { p_client: _client, p_offer: _offer, ...assetScope } = { ...scope, p_offer: null };
    return db.rpc("fo_investigation_asset_cut", {
      p_client: clientId,
      p_kind: dimension.key === "creative" ? "ad" : "adset",
      p_by_round: byRound,
      ...assetScope,
    });
  }
  return db.rpc("fo_cut", {
    p_view: dimension.key === "round" && filter.roundBasis === "event"
      ? "v_metrics_by_event_round"
      : byRound ? dimension.trendView : dimension.view,
    ...scope,
    p_offer: null,
  });
};

export const loadInvestigationDimensions = unstable_cache(
  async (clientId: string, filter: FilterKey): Promise<InvestigationDimension[]> => {
    const db = createReadClient();
    const reads = await Promise.all(INVESTIGATION_DIMENSIONS.map((dimension) =>
      readDimension(db, clientId, filter, dimension, false),
    ));
    return INVESTIGATION_DIMENSIONS.map((dimension, index) => ({
      key: dimension.key,
      label: dimension.label,
      cuts: reads[index].error ? [] : ((reads[index].data as Cut[] | null) ?? []),
      error: reads[index].error ? "This comparison could not be read." : null,
    }));
  },
  ["funnel-investigation-dimensions-v1"],
  { tags: [FUNNEL_TAG], revalidate: 64800 },
);

/** Round-aware versions of the same dimensions. One read per dimension gives
 * every variant across the requested history window, so the UI never fans out
 * into one database request per month or per asset. */
export const loadInvestigationTrendDimensions = unstable_cache(
  async (clientId: string, filter: FilterKey): Promise<InvestigationDimension[]> => {
    const db = createReadClient();
    const scope = reportingScope(clientId, filter);
    const [reads, extrasRead] = await Promise.all([
      Promise.all(INVESTIGATION_DIMENSIONS.map((dimension) =>
        readDimension(db, clientId, filter, dimension, true),
      )),
      db.rpc("fo_investigation_stage_cuts", { ...scope, p_by_round: true }),
    ]);
    const dimensions = INVESTIGATION_DIMENSIONS.map((dimension, index) => ({
      key: dimension.key,
      label: dimension.label,
      cuts: reads[index].error ? [] : ((reads[index].data as Cut[] | null) ?? []),
      error: reads[index].error ? "This history could not be read." : null,
    }));
    if (extrasRead.error) return dimensions;
    return mergeInvestigationExtraCuts(dimensions,
      ((extrasRead.data as InvestigationExtraCut[] | null) ?? []));
  },
  // v3 invalidates failures cached before the investigation RPC migrations
  // were available. A successful migration must not leave the matrix showing
  // the old "history could not be read" result for the full cache lifetime.
  ["funnel-investigation-trend-dimensions-v3"],
  { tags: [FUNNEL_TAG], revalidate: 64800 },
);
