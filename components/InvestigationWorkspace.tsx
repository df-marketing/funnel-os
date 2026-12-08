import Link from "next/link";
import type { Dashboard } from "@/lib/funnel/data";
import { loadInvestigationTrendDimensions } from "@/lib/funnel/investigation";
import { ContributorTrendMatrix } from "@/components/ContributorTrendMatrix";
import { BusinessInvestigationSummary } from "@/components/BusinessInvestigationSummary";
import { createReadClient } from "@/lib/supabase/read";
import { keepsSpend } from "@/lib/funnel/filters";
import { monthWindow, selectMonthlyReport } from "@/lib/funnel/monthly-report";
import { projectRoundJourney } from "@/lib/funnel/round-journey.mjs";
import { fmt, labelOf, type Fmt } from "@/lib/funnel/spine";

const STANDARD = [
  { key: "spend", label: "Ads Spent", fmt: "m" as Fmt, additive: true },
  { key: "rev", label: "Recorded Revenue", fmt: "m" as Fmt, additive: true },
  { key: "roas", label: "Overall ROAS", fmt: "d1" as Fmt, additive: false },
];

const numberOf = (value: unknown) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

type TrendPoint = { key: string; label: string; value: number | null; spike: boolean };

function InvestigationTrend({ points, selectedKey, label, metricFmt, currency }: {
  points: TrendPoint[];
  selectedKey: string;
  label: string;
  metricFmt: Fmt;
  currency?: string | null;
}) {
  const W = 920, H = 250, left = 58, right = 22, top = 25, bottom = 52;
  const plotW = W - left - right, plotH = H - top - bottom;
  const measured = points.flatMap((point) => point.value === null ? [] : [point.value]);
  const max = Math.max(1, ...measured);
  const x = (index: number) => points.length <= 1 ? left + plotW / 2 : left + index / (points.length - 1) * plotW;
  const y = (value: number) => top + (max - value) / max * plotH;
  let open = false;
  const path = points.map((point, index) => {
    if (point.value === null) { open = false; return ""; }
    const command = open ? "L" : "M";
    open = true;
    return `${command}${x(index).toFixed(1)},${y(point.value).toFixed(1)}`;
  }).filter(Boolean).join(" ");
  const labelStep = Math.max(1, Math.ceil(points.length / 9));
  const chosenIndex = points.findIndex((point) => point.key === selectedKey);
  const selected = chosenIndex >= 0 ? points[chosenIndex] : null;

  return <section className="investigation-trend" aria-labelledby="investigation-trend-heading">
    <div className="investigation-panel-head"><div><span className="report-kicker">Results timeline</span>
      <h2 id="investigation-trend-heading">{label} across available months</h2></div>
      <span>{measured.length} measured · markers show ≥10% movement</span></div>
    {!measured.length ? <div className="investigation-empty">No measured monthly values are available for this outcome under the current filters.</div> : <>
      <div className="investigation-chart-scroll">
        <svg className="investigation-chart" viewBox={`0 0 ${W} ${H}`} role="img"
          aria-label={`${label} historical monthly trend`}>
          {[0, .5, 1].map((ratio) => {
            const value = max * ratio, yy = y(value);
            return <g key={ratio}><line className="investigation-grid" x1={left} x2={W - right} y1={yy} y2={yy} />
              <text className="investigation-axis-value" x={left - 9} y={yy + 4}>{fmt(value, metricFmt) ?? "0"}</text></g>;
          })}
          {chosenIndex >= 0 ? <rect className="investigation-selected-band"
            x={Math.max(left, x(chosenIndex) - Math.max(20, plotW / Math.max(points.length, 1) * .36))}
            y={top} width={Math.max(40, plotW / Math.max(points.length, 1) * .72)} height={plotH} /> : null}
          <path className="investigation-line" d={path} />
          {points.map((point, index) => point.value === null ? null : <g key={point.key}>
            <circle className={`investigation-point${point.spike ? " spike" : ""}${point.key === selectedKey ? " selected" : ""}`}
              cx={x(index)} cy={y(point.value)} r={point.key === selectedKey ? 6 : 4} />
            {(index % labelStep === 0 || index === points.length - 1) ? <text className="investigation-axis-label"
              x={x(index)} y={H - 20} textAnchor="middle">{point.label}</text> : null}
          </g>)}
        </svg>
      </div>
      <div className="investigation-chart-caption"><span><i className="trend-dot" /> Monthly value</span>
        <span><i className="trend-dot spike" /> Significant movement</span>
        <strong>{selected?.value === null || selected?.value === undefined
          ? `${selected?.label ?? "Selected month"}: not measured`
          : `${selected.label}: ${labelOf({ label, fmt: metricFmt }, currency)} ${fmt(selected.value, metricFmt)}`}</strong></div>
    </>}
  </section>;
}

export async function InvestigationWorkspace({ data, clientId, currency, params }: {
  data: Pick<Dashboard, "stages" | "baseline" | "byMonth" | "filter">;
  clientId: string;
  currency?: string | null;
  params: Record<string, string | undefined>;
}) {
  const month = selectMonthlyReport(data.byMonth, params.reportMonth, data.baseline).selected;
  const period = monthWindow(month?.cut_key) ?? data.filter.periods;
  const scopedFilter = { ...data.filter, periods: period };
  const selectedMonthIndex = month ? data.byMonth.findIndex((cut) => cut.cut_key === month.cut_key) : -1;
  const historyMonths = selectedMonthIndex >= 0
    ? data.byMonth.slice(Math.max(0, selectedMonthIndex - 5), selectedMonthIndex + 1)
    : [];
  const firstHistoryWindow = monthWindow(historyMonths[0]?.cut_key);
  const lastHistoryWindow = monthWindow(historyMonths.at(-1)?.cut_key);
  const historyPeriod = firstHistoryWindow && lastHistoryWindow
    ? `${firstHistoryWindow.split("..")[0]}..${lastHistoryWindow.split("..")[1]}`
    : period;
  const historyFilter = { ...data.filter, periods: historyPeriod };
  const [trendDimensions, global, scoped] = await Promise.all([
    loadInvestigationTrendDimensions(clientId, historyFilter),
    createReadClient().from("journey_metrics").select("metric, metric_key, client_id, source, event_type, is_core").is("client_id", null),
    createReadClient().from("journey_metrics").select("metric, metric_key, client_id, source, event_type, is_core").eq("client_id", clientId),
  ]);
  const vocabulary = global.error || scoped.error ? [] : [...(global.data ?? []), ...(scoped.data ?? [])];
  const stages = data.stages.filter((stage) => stage.client_id === clientId);
  const monthHref = (key: string) => {
    const q = new URLSearchParams();
    for (const [name, current] of Object.entries(params)) if (current && name !== "reportMonth") q.set(name, current);
    q.set("client", clientId); q.set("view", "investigate"); q.set("reportMonth", key);
    return `/?${q}`;
  };
  const metricHref = (key: string) => {
    const q = new URLSearchParams();
    for (const [name, current] of Object.entries(params)) if (current && name !== "investigateMetric") q.set(name, current);
    q.set("client", clientId); q.set("view", "investigate"); q.set("investigateMetric", key);
    if (month) q.set("reportMonth", month.cut_key);
    return `/?${q}`;
  };
  const mode = params.investigateMode === "matrix" ? "matrix" : "summary";
  const modeHref = (next: "summary" | "matrix") => {
    const q = new URLSearchParams();
    for (const [name, current] of Object.entries(params)) if (current && name !== "investigateMode") q.set(name, current);
    q.set("client", clientId); q.set("view", "investigate"); q.set("investigateMode", next);
    if (month) q.set("reportMonth", month.cut_key);
    return `/?${q}`;
  };

  const sampleProjection = projectRoundJourney({
    stages, clientId, vocabulary,
    sourceKeepsSpend: keepsSpend(scopedFilter.source),
    baseline: null, total: null, cuts: [],
  });
  const options = [
    ...sampleProjection.choices.map((choice) => ({ ...choice, fmt: "i" as Fmt, journey: true, additive: true })),
    ...STANDARD.map((choice) => ({ ...choice, journey: false })),
  ];
  const selected = options.find((option) => option.key === params.investigateMetric)
    ?? options.find((option) => option.journey && option.key === sampleProjection.choices.at(-1)?.key)
    ?? options[0];

  const monthlyJourney = projectRoundJourney({
    stages, clientId, vocabulary,
    sourceKeepsSpend: keepsSpend(scopedFilter.source),
    baseline: null, total: null, cuts: data.byMonth,
  });
  const monthlyByKey = new Map(monthlyJourney.cuts.map((cut) => [cut.cut_key, cut]));
  const projectedTrendDimensions = trendDimensions.map((dimension) => {
    if (!selected?.journey) return dimension;
    const projection = projectRoundJourney({
      stages, clientId, vocabulary,
      sourceKeepsSpend: keepsSpend(historyFilter.source),
      baseline: null, total: null, cuts: dimension.cuts,
    });
    return { ...dimension, cuts: projection.cuts };
  });
  const reviewFilters = {
    product: data.filter.product,
    channel: data.filter.channel,
    country: data.filter.country,
    source: data.filter.source,
    audience: data.filter.audience,
    attribution: data.filter.attribution,
  };
  const reviewSignature = JSON.stringify(reviewFilters);
  let previousTrendValue: number | null = null;
  const trendPoints: TrendPoint[] = data.byMonth.map((cut) => {
    const raw = selected?.journey
      ? monthlyByKey.get(cut.cut_key)?.m?.[selected.key]
      : cut.m[selected?.key as keyof typeof cut.m];
    const current = numberOf(raw);
    const delta = current !== null && previousTrendValue !== null && previousTrendValue !== 0
      ? (current - previousTrendValue) / Math.abs(previousTrendValue) * 100
      : null;
    if (current !== null) previousTrendValue = current;
    return { key: cut.cut_key, label: cut.cut_label, value: current, spike: delta !== null && Math.abs(delta) >= 10 };
  });

  return <>
    <div className="pane-head"><h1>Investigation workspace</h1>
      <p>Internal evidence matrix. It shows what moved together and does not claim why.</p></div>
    <div className="basis-explainer" role="note">
      <span className="basis-explainer-label">Step 2 of 3 · Investigate — What contributed to it?</span>
      <strong>Compare the selected outcome across every variable GT can measure safely.</strong>
      <p>Large percentages are not automatically important: each row also shows absolute volume, its share where the outcome is additive, and spend where available.</p>
    </div>

    {!month ? <div className="notice info"><span className="ico">?</span><div><b>No month is available under the current filters.</b></div></div> : <>
      <div className="investigation-controls">
        <div><span className="filter-label">Reporting month</span><div className="investigation-tabs" role="tablist" aria-label="Reporting month">
          {data.byMonth.map((cut) => <Link key={cut.cut_key} className="investigation-tab" role="tab" href={monthHref(cut.cut_key)}
            aria-selected={cut.cut_key === month.cut_key}>{cut.cut_label}</Link>)}
        </div></div>
        <div><span className="filter-label">Outcome to investigate</span><div className="investigation-tabs outcome-tabs" role="tablist" aria-label="Outcome to investigate">
          {options.map((option) => <Link key={option.key} className="investigation-tab" role="tab" href={metricHref(option.key)}
            aria-selected={option.key === selected?.key}>{option.label}</Link>)}
        </div></div>
      </div>

      <div className="investigation-summary">
        <span>Investigating</span><strong>{selected?.label ?? "Configured outcome"}</strong>
        <small>{month.cut_label} · current product, channel, country, source, audience and attribution filters remain applied</small>
      </div>

      <nav className="investigation-view-switcher" aria-label="Investigation view">
        <Link href={modeHref("summary")} aria-current={mode === "summary" ? "page" : undefined}>
          <span>Business summary</span><small>What changed and what deserves attention</small>
        </Link>
        <Link href={modeHref("matrix")} aria-current={mode === "matrix" ? "page" : undefined}>
          <span>Investigation matrix</span><small>Rounds × variables with spike evidence</small>
        </Link>
      </nav>

      {mode === "summary" ? <>
        <InvestigationTrend points={trendPoints} selectedKey={month.cut_key}
          label={selected?.label ?? "Configured outcome"} metricFmt={selected?.fmt ?? "i"} currency={currency} />
        <BusinessInvestigationSummary dimensions={projectedTrendDimensions}
          metricKey={selected?.key ?? "leads"} metricLabel={selected?.label ?? "Configured outcome"}
          metricFmt={selected?.fmt ?? "i"} additive={selected?.additive ?? true}
          selectedMonth={month.cut_key} trendPoints={trendPoints} matrixHref={modeHref("matrix")}
          reviewKey={`gt-report-review:${clientId}:${month.cut_key}:${selected?.key ?? "metric"}:${reviewSignature}`}
          draftScope={{
            clientId, reportMonth: month.cut_key, metricKey: selected?.key ?? "metric",
            metricLabel: selected?.label ?? "Configured outcome", metricFmt: selected?.fmt ?? "i",
            filterSignature: reviewSignature, filters: reviewFilters,
          }} currency={currency} />
      </> : <ContributorTrendMatrix dimensions={projectedTrendDimensions}
        metricKey={selected?.key ?? "leads"} metricLabel={selected?.label ?? "Configured outcome"}
        metricFmt={selected?.fmt ?? "i"} additive={selected?.additive ?? true} selectedMonth={month.cut_key}
        historyLabel={historyMonths.length
          ? `${historyMonths[0].cut_label} to ${historyMonths.at(-1)?.cut_label}`
          : month.cut_label}
        reviewKey={`gt-report-review:${clientId}:${month.cut_key}:${selected?.key ?? "metric"}:${reviewSignature}`}
        draftScope={{
          clientId, reportMonth: month.cut_key, metricKey: selected?.key ?? "metric",
          metricLabel: selected?.label ?? "Configured outcome", metricFmt: selected?.fmt ?? "i",
          filterSignature: reviewSignature, filters: reviewFilters,
        }} currency={currency} />}

      <div className="notice info"><span className="ico">?</span><div>
        <b>This is evidence, not causation.</b> A variable can move with an outcome because spend shifted, traffic changed or the same people appear in both. Step 3 may cite it only after its absolute weight and data coverage are reviewed.
      </div></div>
    </>}
  </>;
}
