import type { Cut } from "./data";

export type TrendDimensionKey = "round" | "audience" | "creative" | "landing" | "variant" | "source";

export type ContributorPoint = {
  key: string;
  label: string;
  sub: string | null;
  startDate: string | null;
  value: number | null;
  selected: boolean;
};

export type ContributorSpike = {
  deltaPct: number;
  from: number;
  to: number;
  period: string;
  periodKey: string;
};

export type ContributorSeries = {
  key: string;
  label: string;
  points: ContributorPoint[];
  spike: ContributorSpike | null;
  newActivity: string | null;
  peak: number;
};

const finite = (value: unknown) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const shape = (dimension: TrendDimensionKey, cut: Cut) => {
  if (dimension === "round") return {
    seriesKey: "all-rounds", seriesLabel: "All rounds",
    periodKey: cut.cut_key, periodLabel: cut.cut_sub ?? cut.cut_label, periodSub: cut.cut_label,
  };
  if (dimension === "source") return {
    seriesKey: cut.cut_label, seriesLabel: cut.cut_label,
    periodKey: cut.group_key ?? cut.cut_key, periodLabel: cut.group_sub ?? cut.group_label ?? cut.group_key ?? cut.cut_key,
    periodSub: cut.group_label ?? cut.group_key ?? null,
  };
  return {
    seriesKey: cut.group_key ?? cut.cut_label,
    seriesLabel: cut.group_label ?? cut.group_key ?? cut.cut_label,
    periodKey: cut.cut_label, periodLabel: cut.cut_sub ?? cut.cut_label, periodSub: cut.cut_label,
  };
};

/** Builds comparable series without bridging missing periods. A percentage is
 * ranked only when both adjacent values are measured and the earlier value is
 * non-zero; zero-to-positive is labelled as new activity instead. */
export function contributorSeries(
  dimension: TrendDimensionKey,
  cuts: Cut[],
  metricKey: string,
  selectedMonth: string,
): ContributorSeries[] {
  const periods = new Map<string, { key: string; label: string; sub: string | null; startDate: string | null }>();
  const values = new Map<string, { label: string; values: Map<string, number | null> }>();

  for (const cut of cuts) {
    // v_metrics_by_round_source deliberately includes a Total control row so
    // source sums can be audited. It is not itself a source or contributor.
    if (dimension === "source" && cut.cut_label === "Total") continue;
    const row = shape(dimension, cut);
    periods.set(row.periodKey, { key: row.periodKey, label: row.periodLabel, sub: row.periodSub, startDate: cut.start_date ?? null });
    const series = values.get(row.seriesKey) ?? { label: row.seriesLabel, values: new Map<string, number | null>() };
    series.values.set(row.periodKey, finite((cut.m as Record<string, unknown> | undefined)?.[metricKey]));
    values.set(row.seriesKey, series);
  }

  const orderedPeriods = [...periods.values()].sort((a, b) =>
    (a.startDate ?? "9999-12-31").localeCompare(b.startDate ?? "9999-12-31") || a.label.localeCompare(b.label));

  return [...values.entries()].map(([key, series]) => {
    const points = orderedPeriods.map((period) => ({
      ...period,
      value: series.values.has(period.key) ? (series.values.get(period.key) ?? null) : null,
      selected: Boolean(period.startDate?.startsWith(selectedMonth)),
    }));
    let spike: ContributorSpike | null = null;
    let newActivity: string | null = null;
    for (let index = 1; index < points.length; index += 1) {
      const before = points[index - 1].value, now = points[index].value;
      if (before === null || now === null) continue;
      // The history remains visible for context, but a monthly report may only
      // promote evidence whose destination period belongs to the selected
      // report month. Otherwise an old spike can be reviewed as if it happened
      // in the month currently being reported.
      if (!points[index].selected) continue;
      if (before === 0) {
        if (now > 0) newActivity = points[index].label;
        continue;
      }
      const deltaPct = (now - before) / Math.abs(before) * 100;
      if (Math.abs(deltaPct) < 10) continue;
      if (!spike || Math.abs(deltaPct) > Math.abs(spike.deltaPct))
        spike = { deltaPct, from: before, to: now, period: points[index].label, periodKey: points[index].key };
    }
    return {
      key, label: series.label, points, spike, newActivity,
      peak: Math.max(0, ...points.flatMap((point) => point.value === null ? [] : [Math.abs(point.value)])),
    };
  }).sort((a, b) => Math.abs(b.spike?.deltaPct ?? 0) - Math.abs(a.spike?.deltaPct ?? 0) || b.peak - a.peak);
}

export type ContributorMateriality = "high" | "medium" | "small" | "directional";

export type ContributorMovement = {
  dimensionKey: TrendDimensionKey;
  dimension: string;
  seriesKey: string;
  contributor: string;
  deltaPct: number;
  from: number;
  to: number;
  absoluteChange: number;
  period: string;
  periodKey: string;
  contributionShare: number | null;
  materiality: ContributorMateriality;
};

export type ContributorAnalysisPanel = {
  key: TrendDimensionKey;
  label: string;
  error: string | null;
  series: ContributorSeries[];
};

const materialityOrder: Record<ContributorMateriality, number> = {
  high: 4, medium: 3, directional: 2, small: 1,
};

/**
 * One deterministic analysis feeds both the business summary and the matrix.
 * For additive outcomes, contribution share prevents a 1→0 movement from
 * outranking a materially larger contributor merely because both can be 100%.
 * Non-additive rates cannot be summed safely, so they are labelled directional
 * rather than given a fabricated share or impact claim.
 */
export function contributorAnalysis(
  dimensions: Array<{ key: TrendDimensionKey; label: string; error: string | null; cuts: Cut[] }>,
  metricKey: string,
  selectedMonth: string,
  additive: boolean,
): { panels: ContributorAnalysisPanel[]; movements: ContributorMovement[]; newActivity: number } {
  const panels = dimensions.map((dimension) => ({
    key: dimension.key,
    label: dimension.label,
    error: dimension.error,
    series: contributorSeries(dimension.key, dimension.cuts, metricKey, selectedMonth),
  }));

  const movements = panels.flatMap((panel) => panel.series.flatMap((series) => {
    if (!series.spike) return [];
    const periodTotal = additive ? panel.series.reduce((sum, candidate) => {
      const value = candidate.points.find((point) => point.key === series.spike?.periodKey)?.value;
      return sum + (value === null || value === undefined ? 0 : Math.max(0, value));
    }, 0) : 0;
    const contributionShare = additive && periodTotal > 0 ? Math.max(0, series.spike.to) / periodTotal : null;
    const tinyBase = Math.max(Math.abs(series.spike.from), Math.abs(series.spike.to)) <= 1;
    const materiality: ContributorMateriality = !additive
      ? "directional"
      : tinyBase || contributionShare === null || contributionShare < .1
        ? "small"
        : contributionShare >= .25 ? "high" : "medium";
    return [{
      dimensionKey: panel.key, dimension: panel.label, seriesKey: series.key,
      contributor: series.label, ...series.spike,
      absoluteChange: series.spike.to - series.spike.from,
      contributionShare, materiality,
    }];
  })).sort((a, b) => materialityOrder[b.materiality] - materialityOrder[a.materiality]
    || Math.abs(b.absoluteChange) - Math.abs(a.absoluteChange)
    || Math.abs(b.deltaPct) - Math.abs(a.deltaPct));

  const newActivity = panels.reduce((count, panel) =>
    count + panel.series.filter((series) => series.newActivity).length, 0);
  return { panels, movements, newActivity };
}
