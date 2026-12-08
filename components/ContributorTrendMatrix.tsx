import type { CSSProperties } from "react";
import type { InvestigationDimension } from "@/lib/funnel/investigation";
import { contributorAnalysis } from "@/lib/funnel/investigation-trends";
import { fmt, labelOf, type Fmt } from "@/lib/funnel/spine";
import { FindingReviewWorkspace, type ReviewCandidate } from "@/components/FindingReviewWorkspace";

const cellDelta = (before: number | null | undefined, current: number | null) => {
  if (before === null || before === undefined || current === null) return { delta: null, activity: false };
  if (before === 0) return { delta: null, activity: current > 0 };
  return { delta: (current - before) / Math.abs(before) * 100, activity: false };
};

export function ContributorTrendMatrix({ dimensions, metricKey, metricLabel, metricFmt, additive,
  selectedMonth, historyLabel, reviewKey, draftScope, currency }: {
  dimensions: InvestigationDimension[];
  metricKey: string;
  metricLabel: string;
  metricFmt: Fmt;
  additive: boolean;
  selectedMonth: string;
  historyLabel: string;
  reviewKey: string;
  draftScope: {
    clientId: string; reportMonth: string; metricKey: string; metricLabel: string; metricFmt: string;
    filterSignature: string; filters: Record<string, string | null>;
  };
  currency?: string | null;
}) {
  const analysis = contributorAnalysis(dimensions, metricKey, selectedMonth, additive);
  const candidates: ReviewCandidate[] = analysis.movements.slice(0, 12).map((movement, index) => ({
    id: `${metricKey}:${movement.dimensionKey}:${movement.seriesKey}:${movement.period}`,
    rank: index + 1, dimension: movement.dimension, contributor: movement.contributor,
    deltaPct: movement.deltaPct, from: movement.from, to: movement.to, period: movement.period,
    materiality: movement.materiality, contributionShare: movement.contributionShare,
  }));

  return <section className="contributor-trends" aria-labelledby="contributor-trends-heading">
    <div className="report-section-head"><div><span className="report-kicker">Investigation matrix</span>
      <h2 id="contributor-trends-heading">Where did movements happen?</h2></div>
      <p>{historyLabel} · each cell compares with the round immediately before it.</p></div>
    <div className="matrix-reading-guide" role="note">
      <span><i className="matrix-swatch selected" /> Selected reporting month</span>
      <span><i className="matrix-swatch up" /> Increase ≥10%</span>
      <span><i className="matrix-swatch down" /> Decrease ≥10%</span>
      <span><i className="matrix-swatch missing" /> Not measured</span>
      <b>Cell colour shows volume; the arrow shows movement.</b>
    </div>

    <div className="investigation-heatmaps">{analysis.panels.map((panel) => {
      const shown = panel.series.slice(0, 10);
      const periods = shown[0]?.points ?? [];
      return <article className="investigation-heatmap-panel" key={panel.key}>
        <div className="investigation-panel-head"><div><span className="report-kicker">Variable</span><h3>{panel.label}</h3></div>
          <span>{panel.series.length ? `${Math.min(10, panel.series.length)} of ${panel.series.length} variants` : "Unavailable"}</span></div>
        {panel.error ? <p className="dim">{panel.error}</p> : null}
        {!shown.length ? <div className="investigation-empty">No measured history is available for {metricLabel.toLowerCase()} in this variable.</div> :
          <div className="investigation-table-scroll"><table className="investigation-heatmap">
            <thead><tr><th scope="col">Variant</th>{periods.map((period) => <th scope="col" key={period.key} className={period.selected ? "selected" : ""}>
              <span>{period.label}</span>{period.selected ? <small>Selected month</small> : null}</th>)}</tr></thead>
            <tbody>{shown.map((series) => <tr key={series.key}><th scope="row" title={series.label}>{series.label}</th>
              {series.points.map((point, index) => {
                const comparison = cellDelta(index ? series.points[index - 1].value : null, point.value);
                const significant = comparison.delta !== null && Math.abs(comparison.delta) >= 10;
                const intensity = point.value === null || series.peak <= 0 ? 0 : Math.min(1, Math.abs(point.value) / series.peak);
                const title = point.value === null ? `${point.label}: not measured`
                  : `${point.label}: ${fmt(point.value, metricFmt) ?? "—"}${significant ? ` (${comparison.delta! >= 0 ? "+" : ""}${comparison.delta!.toFixed(1)}% vs immediately previous round)` : comparison.activity ? " (new activity from zero)" : ""}`;
                return <td key={point.key} title={title}
                  className={`${point.selected ? "selected " : ""}${significant ? comparison.delta! >= 0 ? "movement-up" : "movement-down" : comparison.activity ? "new-activity" : ""}`}
                  style={{ "--heat": intensity } as CSSProperties}>
                  <strong>{fmt(point.value, metricFmt) ?? "—"}</strong>
                  {significant ? <small>{comparison.delta! >= 0 ? "↑" : "↓"} {Math.abs(comparison.delta!).toFixed(1)}%</small>
                    : comparison.activity ? <small>New</small> : null}
                </td>;
              })}</tr>)}</tbody>
          </table></div>}
        {panel.series.length > 10 ? <p className="dim">Showing the 10 strongest measured variants. The business summary prioritises report candidates by contribution and actual change.</p> : null}
      </article>;
    })}</div>

    {analysis.newActivity ? <p className="contributor-rule"><b>{analysis.newActivity} zero-to-positive movement{analysis.newActivity === 1 ? "" : "s"}</b> marked “New” rather than converted into an infinite percentage.</p> : null}
    <FindingReviewWorkspace candidates={candidates} storageKey={reviewKey} draftScope={draftScope}
      metricLabel={metricLabel} metricFmt={metricFmt} currency={currency} />
    <p className="contributor-rule">Values use {labelOf({ label: metricLabel, fmt: metricFmt }, currency)}. Missing cells remain blank and zero remains a measured zero. Highlighted movements are correlation evidence, not proof of cause.</p>
  </section>;
}
