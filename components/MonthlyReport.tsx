import Link from "next/link";
import type { Dashboard } from "@/lib/funnel/data";
import { createReadClient } from "@/lib/supabase/read";
import { keepsSpend } from "@/lib/funnel/filters";
import { projectRoundJourney } from "@/lib/funnel/round-journey.mjs";
import { selectMonthlyReport } from "@/lib/funnel/monthly-report";
import { fmt, labelOf, type Fmt } from "@/lib/funnel/spine";

const SUMMARY = [
  { key: "spend", label: "Ads Spent", fmt: "m" },
  { key: "rev", label: "Recorded Revenue", fmt: "m" },
  { key: "roas", label: "Overall ROAS", fmt: "d1" },
] as const;

const CORE_STAGE_KEYS: Record<string, string> = {
  impressions: "impr",
  clicks: "clicks",
  leads: "leads",
  attendance: "att",
  preview_purchases: "prevBuy",
  middle_purchases: "midBuy",
};

const value = (raw: unknown) => {
  if (raw === null || raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
};

const change = (now: unknown, previous: unknown) => {
  const n = value(now), p = value(previous);
  return n !== null && p !== null && p !== 0 ? ((n - p) / Math.abs(p)) * 100 : null;
};

const deltaLabel = (delta: number | null) => delta === null
  ? "No comparable prior value"
  : `${delta > 0 ? "+" : ""}${delta.toFixed(1)}% vs previous month`;

export async function MonthlyReport({ data, clientId, currency, params, staff = false }: {
  data: Pick<Dashboard, "stages" | "baseline" | "total" | "byMonth" | "filter">;
  clientId: string;
  currency?: string | null;
  params: Record<string, string | undefined>;
  staff?: boolean;
}) {
  const report = selectMonthlyReport(data.byMonth, params.reportMonth, data.baseline);
  const db = createReadClient();
  const fields = "metric, metric_key, client_id, source, event_type, is_core";
  const [global, scoped] = await Promise.all([
    db.from("journey_metrics").select(fields).is("client_id", null),
    db.from("journey_metrics").select(fields).eq("client_id", clientId),
  ]);
  const vocabulary = global.error || scoped.error ? [] : [...(global.data ?? []), ...(scoped.data ?? [])];
  const stages = data.stages.filter((stage) => stage.client_id === clientId);
  const projection = projectRoundJourney({
    stages,
    clientId,
    vocabulary,
    sourceKeepsSpend: keepsSpend(data.filter.source),
    baseline: data.baseline,
    total: data.total,
    cuts: data.byMonth,
  });
  const projectedSelected = projection.cuts.find((cut) => cut.cut_key === report.selected?.cut_key) ?? null;
  const projectedPrevious = projection.cuts.find((cut) => cut.cut_key === report.previous?.cut_key) ?? null;
  const configuredCoreKeys = new Set(stages.flatMap((stage) => {
    const key = CORE_STAGE_KEYS[stage.stage_metric ?? ""];
    return key ? [key] : [];
  }));
  const standardMovements = report.significant.filter((move) => !configuredCoreKeys.has(move.key));
  const stageMovements = projection.choices.flatMap((stage) => {
    const now = value(projectedSelected?.m?.[stage.key]);
    const previous = value(projectedPrevious?.m?.[stage.key]);
    const delta = change(now, previous);
    return now !== null && delta !== null && Math.abs(delta) >= 10
      ? [{ ...stage, now, delta }]
      : [];
  });

  const href = (month: string) => {
    const q = new URLSearchParams();
    for (const [key, current] of Object.entries(params)) if (current && key !== "reportMonth") q.set(key, current);
    q.set("client", clientId);
    q.set("view", "report");
    q.set("reportMonth", month);
    return `/?${q}`;
  };

  return <>
    <div className="pane-head">
      <h1>Monthly report</h1>
      <p>Read-only reporting foundation using the same filtered month calculations as By month.</p>
    </div>
    <div className="basis-explainer" role="note">
      <span className="basis-explainer-label">Step 1 of 3 · Results — What happened?</span>
      <strong>Review measured performance before investigating what contributed to it.</strong>
      <p>This page reports movements, not causes. Step 2 reviews contributing evidence; Step 3 turns approved findings into the client PowerPoint.</p>
    </div>

    {!report.selected ? <div className="notice info"><span className="ico">?</span><div>
      <b>No monthly result is available for the current filters.</b> Change the period or filters, then return to this report.
    </div></div> : <>
      <div className="report-months" aria-label="Report month">
        <span className="filter-label">Reporting month</span>
        <div className="filter-opts">
          {data.byMonth.map((cut) => <Link key={cut.cut_key} href={href(cut.cut_key)} className="filter-opt"
            aria-pressed={cut.cut_key === report.selected?.cut_key}>{cut.cut_label}</Link>)}
        </div>
      </div>

      <section className="report-section" aria-labelledby="report-overview">
        <div className="report-section-head"><div><span className="report-kicker">Results</span>
          <h2 id="report-overview">{report.selected.cut_label}</h2></div>
          <p>{report.previous ? `Compared with ${report.previous.cut_label}` : "First available month — no prior month to compare."}</p>
        </div>
        <div className="report-cards">
          {SUMMARY.map((metric) => {
            const now = report.selected?.m?.[metric.key];
            const before = report.previous?.m?.[metric.key];
            const shown = fmt(now, metric.fmt as Fmt);
            return <article className="report-card" key={metric.key}>
              <span>{labelOf(metric, currency)}</span>
              <strong>{shown ?? "—"}</strong>
              <small>{shown === null ? "Not measured for this cut" : deltaLabel(change(now, before))}</small>
            </article>;
          })}
        </div>
      </section>

      <section className="report-section" aria-labelledby="report-journey">
        <div className="report-section-head"><div><span className="report-kicker">Configured journey</span>
          <h2 id="report-journey">Stage totals</h2></div>
          <p>Names and order come from this client&rsquo;s journey configuration.</p>
        </div>
        {projection.unavailable.length ? <div className="notice info"><span className="ico">?</span><div>
          <b>Some configured stages cannot yet be measured safely.</b>
          {projection.unavailable.map((message) => <p key={message}>{message}</p>)}
        </div></div> : null}
        <div className="report-cards journey-report-cards">
          {projection.choices.map((stage) => {
            const now = projectedSelected?.m?.[stage.key];
            const before = projectedPrevious?.m?.[stage.key];
            const shown = fmt(now, "i");
            return <article className="report-card" key={stage.key}>
              <span>{stage.label}</span><strong>{shown ?? "—"}</strong>
              <small>{shown === null ? "Not measured for this cut" : deltaLabel(change(now, before))}</small>
            </article>;
          })}
        </div>
      </section>

      <section className="report-section" aria-labelledby="report-movements">
        <div className="report-section-head"><div><span className="report-kicker">Evidence</span>
          <h2 id="report-movements">Significant movements</h2></div>
          <p>At least 10% month-on-month, excluding thin-rate samples and neutral inputs.</p>
        </div>
        {stageMovements.length || standardMovements.length ? <div className="report-movements">
          {stageMovements.map((move) => <article key={move.key}
            className={`report-move ${move.delta > 0 ? "better" : "worse"}`}>
            <div><strong>{move.label}</strong><span>{move.delta > 0 ? "increased" : "decreased"}</span></div>
            <p>{fmt(move.now, "i") ?? "—"} · {deltaLabel(move.delta)}</p>
          </article>)}
          {standardMovements.map((move) => <article key={move.key} className={`report-move ${move.verdict}`}>
            <div><strong>{move.label}</strong><span>{move.verdict}</span></div>
            <p>{fmt(move.now, move.fmt) ?? "—"} · {deltaLabel(move.deltaPct)}</p>
          </article>)}
        </div> : <div className="notice info"><span className="ico">→</span><div>
          <b>No reliable significant movement was detected.</b> The available measured trend is within the current materiality and sample-size rules.
        </div></div>}
      </section>

      <div className="notice info"><span className="ico">!</span><div>
        <b>Reach and Frequency are not used as monthly findings yet.</b> Meta deduplicates Reach at the requested query scope, so campaign-level rows must not be summed and presented as a whole-month audience.
      </div></div>
      {staff ? <div className="report-next"><div><span className="report-kicker">Next step</span><strong>Investigate what contributed to these movements.</strong></div>
        <Link className="btn" href={href(report.selected.cut_key).replace("view=report", "view=investigate")}>Open investigation</Link></div> : null}
    </>}
  </>;
}
