import Link from "next/link";
import type { InvestigationDimension } from "@/lib/funnel/investigation";
import { contributorAnalysis, type ContributorMateriality } from "@/lib/funnel/investigation-trends";
import { FindingReviewWorkspace, type ReviewCandidate } from "@/components/FindingReviewWorkspace";
import { fmt, labelOf, type Fmt } from "@/lib/funnel/spine";

const materialityCopy: Record<ContributorMateriality, { label: string; explanation: string }> = {
  high: { label: "Broad contribution", explanation: "At least 25% of the measured outcome in this variable." },
  medium: { label: "Meaningful contribution", explanation: "Between 10% and 25% of the measured outcome in this variable." },
  small: { label: "Small-base movement", explanation: "Below 10% of the measured outcome, or a movement involving one result or less." },
  directional: { label: "Directional movement", explanation: "This rate cannot be added into a contribution share." },
};

type TrendPoint = { key: string; label: string; value: number | null; spike: boolean };

export function BusinessInvestigationSummary({ dimensions, metricKey, metricLabel, metricFmt, additive,
  selectedMonth, trendPoints, matrixHref, reviewKey, draftScope, currency }: {
  dimensions: InvestigationDimension[];
  metricKey: string;
  metricLabel: string;
  metricFmt: Fmt;
  additive: boolean;
  selectedMonth: string;
  trendPoints: TrendPoint[];
  matrixHref: string;
  reviewKey: string;
  draftScope: {
    clientId: string; reportMonth: string; metricKey: string; metricLabel: string; metricFmt: string;
    filterSignature: string; filters: Record<string, string | null>;
  };
  currency?: string | null;
}) {
  const analysis = contributorAnalysis(dimensions, metricKey, selectedMonth, additive);
  const selectedIndex = trendPoints.findIndex((point) => point.key === selectedMonth);
  const current = selectedIndex >= 0 ? trendPoints[selectedIndex] : null;
  let previous: TrendPoint | null = null;
  for (let index = selectedIndex - 1; index >= 0; index -= 1) {
    if (trendPoints[index].value !== null) { previous = trendPoints[index]; break; }
  }
  const monthlyDelta = current?.value !== null && current?.value !== undefined
    && previous?.value !== null && previous?.value !== undefined && previous.value !== 0
    ? (current.value - previous.value) / Math.abs(previous.value) * 100 : null;
  const candidates: ReviewCandidate[] = analysis.movements.slice(0, 12).map((movement, index) => ({
    id: `${metricKey}:${movement.dimensionKey}:${movement.seriesKey}:${movement.period}`,
    rank: index + 1, dimension: movement.dimension, contributor: movement.contributor,
    deltaPct: movement.deltaPct, from: movement.from, to: movement.to, period: movement.period,
    materiality: movement.materiality, contributionShare: movement.contributionShare,
  }));

  return <>
    <section className="business-investigation" aria-labelledby="business-investigation-heading">
      <div className="report-section-head"><div><span className="report-kicker">Business summary</span>
        <h2 id="business-investigation-heading">What deserves attention?</h2></div>
        <Link className="btn secondary" href={matrixHref}>Open detailed matrix</Link></div>
      <div className="business-result-strip">
        <article><span>Selected result</span><strong>{current?.value === null || current?.value === undefined ? "—" : fmt(current.value, metricFmt)}</strong><small>{current?.label ?? selectedMonth}</small></article>
        <article><span>Change vs previous measured month</span><strong className={monthlyDelta === null ? "" : monthlyDelta >= 0 ? "up" : "down"}>{monthlyDelta === null ? "Not comparable" : `${monthlyDelta >= 0 ? "+" : ""}${monthlyDelta.toFixed(1)}%`}</strong><small>{previous ? `${fmt(previous.value, metricFmt) ?? "—"} in ${previous.label}` : "No earlier measured month"}</small></article>
        <article><span>Supporting movements</span><strong>{analysis.movements.length}</strong><small>Across {analysis.panels.filter((panel) => panel.series.length).length} measured variables</small></article>
      </div>
      <div className="business-summary-guide" role="note"><b>Read impact before percentage.</b>
        <span>A 1→0 movement is −100%, but it remains a small-base movement. Contribution labels use the selected outcome’s actual share within each variable.</span></div>
      {!analysis.movements.length ? <div className="notice info"><span className="ico">→</span><div>
        <b>No reliable movement reached the 10% review threshold in this reporting month.</b> This is a normal result, not an error.
      </div></div> : <div className="business-finding-grid">{analysis.movements.slice(0, 5).map((movement, index) => {
        const copy = materialityCopy[movement.materiality];
        return <article className={`business-finding ${movement.materiality}`} key={`${movement.dimensionKey}:${movement.seriesKey}:${movement.periodKey}`}>
          <header><span>#{index + 1} · {movement.dimension}</span><b className={`materiality ${movement.materiality}`} title={copy.explanation}>{copy.label}</b></header>
          <h3 title={movement.contributor}>{movement.contributor}</h3>
          <div className="business-movement"><strong className={movement.deltaPct >= 0 ? "up" : "down"}>{movement.deltaPct >= 0 ? "↑" : "↓"} {Math.abs(movement.deltaPct).toFixed(1)}%</strong>
            <span>{fmt(movement.from, metricFmt) ?? "—"} → {fmt(movement.to, metricFmt) ?? "—"}</span></div>
          <dl><div><dt>Actual change</dt><dd>{movement.absoluteChange >= 0 ? "+" : ""}{fmt(movement.absoluteChange, metricFmt) ?? "—"}</dd></div>
            <div><dt>Contribution</dt><dd>{movement.contributionShare === null
              ? additive ? "No positive total" : "Not additive"
              : `${(movement.contributionShare * 100).toFixed(1)}% share`}</dd></div>
            <div><dt>Period</dt><dd>{movement.period}</dd></div></dl>
        </article>;
      })}</div>}
      {analysis.newActivity ? <p className="contributor-rule"><b>{analysis.newActivity} {analysis.newActivity === 1 ? "new activity" : "new activities"}</b> started from zero and is deliberately excluded from percentage ranking.</p> : null}
      <p className="business-causation"><b>What this means:</b> these variables moved alongside {labelOf({ label: metricLabel, fmt: metricFmt }, currency).trim().toLowerCase()}. They are evidence to investigate—not proof of cause.</p>
    </section>
    <FindingReviewWorkspace candidates={candidates} storageKey={reviewKey} draftScope={draftScope}
      metricLabel={metricLabel} metricFmt={metricFmt} currency={currency} />
  </>;
}
