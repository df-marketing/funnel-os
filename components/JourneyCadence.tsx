import Link from "next/link";
import type { Dashboard } from "@/lib/funnel/data";
import { keepsSpend } from "@/lib/funnel/filters";
import {
  completeJourneySpine, journeyPlotCuts, projectJourneyPeriod,
} from "@/lib/funnel/round-journey.mjs";
import { chartModel, VS_OPTIONS } from "@/lib/funnel/chart";
import { SPINE, type Fmt } from "@/lib/funnel/spine";
import { SpineChart } from "./SpineChart";
import { SpineTable } from "./SpineTable";

type Cadence = "month" | "week";
type Choice = {
  key: string;
  sourceKey: string;
  label: string;
  short: string;
  fmt: Fmt;
  group: "journey" | "calculated";
};

const COPY = {
  month: {
    heading: "By month",
    title: "Month comparison",
    sub: "one column per reporting month · configured journey and calculated metrics",
    notice: <><b>A round belongs to its reporting month as a whole.</b> A round whose code names a month
      that overlaps its dates stays in that named month; otherwise GT uses its opening month. This keeps
      the spend and the outcomes it paid for together.</>,
    note: <>Configured journey stages keep the names and order supplied for this client. A month with a
      configured round but no measurement remains &ldquo;—&rdquo;; measured zero remains 0. Reach is not
      formed by adding round reach because the same person may appear in more than one round.</>,
  },
  week: {
    heading: "By week",
    title: "Week comparison",
    sub: "one column per calendar week · configured journey and calculated metrics",
    notice: <><b>This tab appears for products configured to report weekly.</b> Weekly columns use the
      recorded dates already returned by GT&rsquo;s reporting cut; no imported record is moved or rewritten.</>,
    note: <>Configured journey stages use the same measurement mapping as By month and By round. A week
      with no recorded measurement remains &ldquo;—&rdquo;; measured zero remains 0. Reach is not added across
      rows where that would count the same person more than once.</>,
  },
} as const;

/**
 * Journey-aware month/week reporting. The database already returns custom
 * metric keys in each cut; this component decides which client-specific rows
 * and graph choices are safe to expose without recalculating any value.
 */
export function JourneyCadence({ data, clientId, currency, params, cadence }: {
  data: Pick<Dashboard, "stages" | "vocabulary" | "baseline" | "total" | "byMonth" | "byWeek" | "filter" | "elsewhere">;
  clientId: string;
  currency?: string | null;
  params: Record<string, string | undefined>;
  cadence: Cadence;
}) {
  const rawCuts = cadence === "month" ? data.byMonth : data.byWeek;
  const stages = data.stages.filter((stage) => stage.client_id === clientId);
  const projection = projectJourneyPeriod({
    stages,
    clientId,
    vocabulary: data.vocabulary ?? [],
    sourceKeepsSpend: keepsSpend(data.filter.source),
    baseline: data.baseline,
    total: data.total,
    cuts: rawCuts,
  });
  const table = completeJourneySpine(projection, {
    stages,
    baseline: data.baseline,
    total: data.total,
    cuts: rawCuts,
    spine: SPINE,
  });

  const journeyMetricKeys = new Set(projection.choices.flatMap((choice) =>
    choice.metricKey ? [choice.metricKey] : []));
  const choices: Choice[] = [
    ...projection.choices.map((choice) => ({
      key: choice.key,
      sourceKey: choice.key,
      label: choice.label,
      short: choice.label,
      fmt: "i" as Fmt,
      group: "journey" as const,
    })),
    ...VS_OPTIONS.filter((choice) => choice.kind === "efficiency" || !journeyMetricKeys.has(choice.metric))
      .map((choice) => ({
        key: `calculated:${choice.key}`,
        sourceKey: choice.metric,
        label: choice.label,
        short: choice.short,
        fmt: choice.fmt,
        group: "calculated" as const,
      })),
  ];
  const selected = choices.find((choice) => choice.key === params.periodMetric)
    ?? choices.find((choice) => choice.key === `calculated:${params.vs}`)
    ?? choices.find((choice) => table.cuts.some((cut) => cut.m[choice.sourceKey] != null))
    ?? choices[0];
  const graph = params.mode === "graph";
  const plotted = selected ? journeyPlotCuts({ ...projection, cuts: table.cuts }, selected.sourceKey) : [];
  const model = selected ? chartModel(plotted, "leads", {
    reportingPreview: true,
    option: {
      key: selected.key,
      metric: "leads",
      short: selected.short,
      label: selected.label,
      fmt: selected.fmt,
      kind: "amount",
      betterWhen: "higher",
    },
  }) : null;
  if (model && selected) {
    model.right.label = selected.label;
    model.vs = { ...model.vs, label: selected.label, short: selected.short };
  }

  const href = (mode: "table" | "graph", metric = selected?.key) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value && key !== "periodMetric") q.set(key, value);
    q.set("client", clientId);
    q.set("view", cadence);
    q.set("mode", mode);
    if (metric) q.set("periodMetric", metric);
    return `/?${q}`;
  };
  const copy = COPY[cadence];

  return <>
    <div className="pane-controls">
      <div className="seg small" role="group" aria-label="View">
        <Link href={href("table")} aria-pressed={!graph}>Table</Link>
        <Link href={href("graph")} aria-pressed={graph}>Graph</Link>
      </div>
      {graph ? <div className="vs">
        {(["journey", "calculated"] as const).map((group) => {
          const options = choices.filter((choice) => choice.group === group);
          return options.length ? <div className="vs-row" key={group}>
            <span className="filter-label">{group === "journey" ? "Spend vs journey" : "or calculated"}</span>
            <div className="filter-opts">{options.map((choice) => <Link key={choice.key}
              href={href("graph", choice.key)} className="filter-opt" aria-pressed={selected?.key === choice.key}
              title={`Plot ad spend against ${choice.label}`}>{choice.short}</Link>)}</div>
          </div> : null;
        })}
      </div> : null}
    </div>
    <div className="pane-head"><h1>{copy.heading}</h1>
      <p>Every client sees its own configured journey; calculated reporting metrics remain available below it.</p></div>
    {projection.unavailable.length ? <div className="notice info"><span className="ico">?</span><div>
      <b>Some configured stages cannot be measured safely.</b>
      {projection.unavailable.map((message) => <p key={message}>{message}</p>)}
    </div></div> : null}
    {graph ? model ? <SpineChart title="Input against outcome"
      sub={`ad spend against ${selected?.label ?? "configured stage"} · ${cadence} comparison`}
      cuts={plotted} vs="leads" model={model} currency={currency} elsewhere={data.elsewhere}
      notice="The Total and Baseline remain on the Table view; neither is plotted as a reporting period." /> : null
      : <SpineTable title={copy.title} sub={copy.sub} rows={table.rows}
        baseline={table.baseline} total={table.total} cuts={table.cuts} currency={currency}
        notice={copy.notice} note={copy.note} />}
  </>;
}
