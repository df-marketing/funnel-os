import Link from "next/link";
import type { Dashboard } from "@/lib/funnel/data";
import { createReadClient } from "@/lib/supabase/read";
import { verifiedPreviewCut } from "@/lib/funnel/period-reporting";
import { keepsSpend } from "@/lib/funnel/filters";
import { completeRoundSpine, projectRoundJourney, roundPlotCuts } from "@/lib/funnel/round-journey.mjs";
import { chartModel } from "@/lib/funnel/chart";
import { SPINE } from "@/lib/funnel/spine";
import { SpineTable } from "./SpineTable";
import { SpineChart } from "./SpineChart";

export async function RoundJourney({ data, clientId, currency, params, reportingPreview = false }: {
  data: Pick<Dashboard, "stages" | "baseline" | "total" | "columns" | "filter" | "elsewhere" | "reportingPreview">;
  clientId: string;
  currency?: string | null;
  params: Record<string, string | undefined>;
  reportingPreview?: boolean;
}) {
  // The page has already checked client access. These are metadata reads only;
  // figures still come from the existing filtered fo_cut calls.
  let vocabulary;
  if (reportingPreview) {
    vocabulary = data.reportingPreview?.vocabulary ?? null;
  } else {
    const db = createReadClient();
    const fields = "metric, metric_key, client_id, source, event_type, is_core";
    const [global, scoped] = await Promise.all([
      db.from("journey_metrics").select(fields).is("client_id", null),
      db.from("journey_metrics").select(fields).eq("client_id", clientId),
    ]);
    vocabulary = global.error || scoped.error ? [] : [...(global.data ?? []), ...(scoped.data ?? [])];
  }
  const trusted = (cut: Dashboard["total"]) => reportingPreview && cut
    ? verifiedPreviewCut(cut, clientId, vocabulary) : cut;
  const stages = reportingPreview ? data.stages.filter((item) => item.client_id === clientId) : data.stages;
  const baseline = trusted(data.baseline);
  const total = trusted(data.total);
  const cuts = data.columns.map((cut) => trusted(cut)!);
  const projection = projectRoundJourney({
    stages,
    clientId, vocabulary: vocabulary ?? [],
    sourceKeepsSpend: keepsSpend(data.filter.source),
    baseline, total, cuts,
  });
  const table = completeRoundSpine(projection, { stages, baseline, total, cuts, spine: SPINE });
  const graph = params.mode === "graph";
  const eventBasis = data.filter.roundBasis === "event";
  const basisExplanation = eventBasis ? {
    label: "Occurred during this round",
    summary: "Use Event date to see when each imported journey event actually happened.",
    detail: "GT matches the event date to the selected client's configured round windows. Events outside every configured round are not forced into a round column.",
  } : {
    label: "Attributed to this round",
    summary: "Use Acquisition to see which round originally produced the customer and their later outcomes.",
    detail: "Later journey events stay credited to the acquisition round selected by GT's existing attribution rules.",
  };
  const selected = projection.choices.find((c) => c.key === params.roundMetric)
    ?? projection.choices.find((c) => projection.cuts.some((cut) => cut.m[c.key] != null))
    ?? projection.choices[0];
  const href = (mode: string, metric = selected?.key, clearAsset = false) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value && (key !== "reporting" || reportingPreview)) q.set(key, value);
    q.set("client", clientId); q.set("view", "round"); q.set("mode", mode);
    if (clearAsset) q.delete("asset");
    if (metric) q.set("roundMetric", metric);
    return `/?${q}`;
  };
  const basisHref = (basis: "acquisition" | "event") => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value && (key !== "reporting" || reportingPreview)) q.set(key, value);
    q.set("client", clientId); q.set("view", "round");
    if (basis === "event") q.set("roundBasis", "event"); else q.delete("roundBasis");
    return `/?${q}`;
  };
  // Reuse the existing plot geometry, with its one outcome slot populated
  // exclusively from the same projected cells the table renders.
  const selectedFmt = selected ? projection.rows.find((row) => row.key === selected.key)?.fmt ?? "i" : "i";
  const model = selected ? chartModel(roundPlotCuts(projection, selected.key), "leads",
    reportingPreview ? { reportingPreview: true, option: {
      key: selected.key, metric: "leads", short: selected.label, label: selected.label,
      fmt: selectedFmt, kind: "amount", betterWhen: "higher",
    } } : undefined) : null;
  if (model && selected) {
    model.right.label = selected.label;
    model.vs = { ...model.vs, label: selected.label, short: selected.label };
  }
  return <>
    <div className="pane-controls">
      <div className="vs"><div className="vs-row">
        <span className="filter-label">Round basis</span>
        <div className="filter-opts">
          <Link href={basisHref("acquisition")} className="filter-opt" aria-pressed={!eventBasis}>Acquisition</Link>
          <Link href={basisHref("event")} className="filter-opt" aria-pressed={eventBasis}>Event date</Link>
        </div>
      </div></div>
      <div className="seg small" role="group" aria-label="View">
        <Link href={href("table")} aria-pressed={!graph}>Table</Link>
        <Link href={href("graph")} aria-pressed={graph}>Graph</Link>
      </div>
      {data.filter.asset ? <Link className="drill-chip" href={href(graph ? "graph" : "table", selected?.key, true)}
        title={`Stop looking at ${data.filter.asset} on its own`}>
        <span>{data.filter.asset}</span><b aria-hidden>×</b>
      </Link> : null}
      {graph ? <div className="vs"><div className="vs-row">
        <span className="filter-label">Spend vs</span>
        <div className="filter-opts">
          {projection.choices.map((c) => <Link key={c.key} href={href("graph", c.key)}
            className="filter-opt" aria-pressed={selected?.key === c.key}>{c.label}</Link>)}
        </div>
      </div></div> : null}
    </div>
    <div className="pane-head"><h1>By round</h1><p>Choose how journey outcomes are assigned to rounds. The selected basis applies to both the table and graph.</p></div>
    <div className="basis-explainer" role="note" aria-label={"Current round basis: " + basisExplanation.label}>
      <span className="basis-explainer-label">Current view · {basisExplanation.label}</span>
      <strong>{basisExplanation.summary}</strong>
      <p>{basisExplanation.detail}</p>
    </div>
    {!projection.choices.length ? <div className="notice info">No journey stages are configured.</div> : null}
    {projection.unavailable.length ? <div className="notice info">
      <span className="ico">?</span><div>{projection.unavailable.map((message) =>
        <p key={message}>{message}</p>)}</div>
    </div> : null}
    {graph ? model ? <SpineChart title="Input against outcome"
      sub={`ad spend against ${selected?.label ?? "configured stage"} · ${eventBasis ? "event date" : "acquisition"} basis`} cuts={projection.cuts}
      vs="leads" model={model} reportingPreview={reportingPreview} currency={currency} elsewhere={data.elsewhere}
      notice="The Table view shows the Total and Baseline separately; neither is plotted as a round." /> : null :
      <SpineTable title="Round comparison" sub={`configured journey and calculated metrics · ${eventBasis ? "event date" : "acquisition"} basis`}
        rows={table.rows} reportingPreview={reportingPreview} baseline={table.baseline} total={table.total}
        cuts={table.cuts} currency={currency}
        note="Configured journey stages keep their client-supplied names. Percentages and unit economics use the same calculated metric spine as By month; unavailable measurements remain — and measured zero remains 0." />}
  </>;
}
