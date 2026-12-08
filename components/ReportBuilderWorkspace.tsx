"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { loadBrowserDrafts } from "@/lib/reporting/local-report-drafts";
import { buildReportSlides, selectedFindings, type ReportResults } from "@/lib/reporting/report-presentation";
import type { DraftInput } from "@/lib/reporting/report-drafts";
import { sharedDraftToInput, type SharedDraft } from "@/lib/reporting/shared-report-drafts";

type MonthOption = { key: string; label: string };
const statusLabel = { draft: "Draft", review: "Ready for review", approved: "Approved" };
const mergeDrafts = (shared: DraftInput[], local: DraftInput[]) => {
  const merged = new Map<string, DraftInput>();
  for (const draft of local) merged.set(`${draft.metricKey}:${draft.filterSignature}`, draft);
  for (const draft of shared) merged.set(`${draft.metricKey}:${draft.filterSignature}`, draft);
  return [...merged.values()];
};

function MiniTrend({ label, points, tone }: {
  label: string; points: ReportResults["revenueHistory"]; tone: "orange" | "teal";
}) {
  const measured = points.filter((point) => point.value !== null).slice(-6);
  const maximum = Math.max(...measured.map((point) => Math.abs(point.value ?? 0)), 1);
  return <div className={`slide-mini-trend ${tone}`}><span>{label}</span><div>
    {measured.map((point) => <i key={point.key} title={`${point.label}: ${point.value?.toLocaleString()}`}
      style={{ height: `${Math.max(8, Math.abs(point.value ?? 0) / maximum * 100)}%` }} />)}
  </div></div>;
}

export function ReportBuilderWorkspace({ clientId, months, initialMonth, results }: {
  clientId: string; months: MonthOption[]; initialMonth?: string; results: ReportResults | null;
}) {
  const router = useRouter();
  const search = useSearchParams();
  const [month, setMonth] = useState(initialMonth && months.some((item) => item.key === initialMonth)
    ? initialMonth : months.at(-1)?.key ?? "");
  const [drafts, setDrafts] = useState<DraftInput[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [message, setMessage] = useState("Loading report drafts…");
  const [exportState, setExportState] = useState<"idle" | "working" | "error">("idle");
  const [exportMessage, setExportMessage] = useState("");

  useEffect(() => {
    const resolved = initialMonth && months.some((item) => item.key === initialMonth) ? initialMonth : months.at(-1)?.key ?? "";
    setMonth(resolved);
  }, [initialMonth, months]);

  useEffect(() => {
    if (!month) return;
    const controller = new AbortController();
    const local = loadBrowserDrafts(clientId, month);
    setDrafts(local); setState("loading"); setMessage("Loading report drafts…");
    fetch(`/api/report-drafts?${new URLSearchParams({ client: clientId, month })}`, { signal: controller.signal })
      .then(async (response) => ({ response, body: await response.json() }))
      .then(({ response, body }) => {
        if (!response.ok) {
          setState(body.code === "report_schema_missing" ? "missing" : "error");
          setMessage(body.code === "report_schema_missing"
            ? local.length ? "Using browser drafts. Shared report storage has not been activated in this environment." : "The report-review migration has not been applied to this environment yet. Existing GT reporting is unaffected."
            : body.error ?? "Report drafts could not be loaded.");
          return;
        }
        const shared = (body.drafts ?? []).map((draft: SharedDraft) => sharedDraftToInput(draft));
        const merged = mergeDrafts(shared, local);
        setDrafts(merged); setState("ready");
        setMessage(merged.length ? "" : "No report draft has been saved for this month yet.");
      }).catch((error: Error) => {
        if (error.name === "AbortError") return;
        setState("error"); setMessage(local.length ? "Shared drafts could not be reached. Using browser drafts." : "Report drafts could not be reached.");
      });
    return () => controller.abort();
  }, [clientId, month]);

  // Browser drafts remain useful while writing, but only a versioned shared
  // approval may enter a client-facing export.
  const approvedSharedDrafts = useMemo(() => drafts.filter((draft) => draft.expectedVersion !== undefined && draft.status === "approved"), [drafts]);
  const findings = useMemo(() => selectedFindings(approvedSharedDrafts), [approvedSharedDrafts]);
  const awaitingApproval = useMemo(() => drafts.filter((draft) => draft.status !== "approved"
    && draft.findings.some((finding) => finding.status === "selected")).length, [drafts]);
  const slides = useMemo(() => results ? buildReportSlides(results, approvedSharedDrafts) : [], [results, approvedSharedDrafts]);
  const complete = findings.length > 0 && findings.every((finding) => finding.context.trim() && finding.recommendation.trim());
  const chooseMonth = (key: string) => {
    const q = new URLSearchParams(search.toString()); q.set("client", clientId); q.set("view", "builder"); q.set("reportMonth", key);
    setMonth(key); router.push(`/?${q}`);
  };
  const investigationHref = (draft?: DraftInput) => {
    const q = new URLSearchParams(search.toString());
    q.set("client", clientId); q.set("view", "investigate"); q.set("reportMonth", month); q.set("investigateMode", "summary");
    if (draft) q.set("investigateMetric", draft.metricKey); else q.delete("investigateMetric");
    return `/?${q}`;
  };
  const download = async () => {
    if (!results || !complete) return;
    setExportState("working"); setExportMessage("Preparing the editable PowerPoint…");
    try {
      const response = await fetch("/api/report-drafts/export", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          clientId, reportMonth: results.reportMonth, filters: results.filters,
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        setExportState("error"); setExportMessage(body.error ?? "The PowerPoint could not be generated."); return;
      }
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition") ?? "";
      const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `${clientId}-${month}-report.pptx`;
      const url = URL.createObjectURL(blob); const anchor = document.createElement("a");
      anchor.href = url; anchor.download = filename; document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
      setExportState("idle"); setExportMessage("PowerPoint downloaded.");
    } catch {
      setExportState("error"); setExportMessage("The PowerPoint download could not be reached.");
    }
  };

  return <>
    <div className="pane-head"><h1>Report builder</h1><p>Step 3 turns reviewed evidence into a controlled, client-facing monthly report.</p></div>
    <div className="basis-explainer" role="note">
      <span className="basis-explainer-label">Step 3 of 3 · Report — What actually matters?</span>
      <strong>Review the exact slide sequence before downloading an editable PowerPoint.</strong>
      <p>The deck reads calculated results and reviewed findings. It never rewrites imported facts, mappings or calculations.</p>
    </div>
    <div className="report-months report-builder-months">
      <span className="filter-label">Reporting month</span><div className="report-month-tabs" role="tablist" aria-label="Reporting month">
        {months.map((item) => <button key={item.key} type="button" role="tab" className="report-month-tab" aria-selected={month === item.key}
          tabIndex={month === item.key ? 0 : -1}
          onClick={() => chooseMonth(item.key)}>{item.label}</button>)}
      </div>
    </div>
    {state === "loading" ? <div className="investigation-empty">Loading report drafts…</div> : null}
    {state === "missing" || state === "error" ? <div className="notice info"><span className="ico">!</span><div>
      <b>{drafts.length ? "Browser report draft loaded." : "Shared Report Builder is not writable in this environment yet."}</b> {message}
    </div></div> : null}
    {!results ? <div className="notice info"><span className="ico">?</span><div><b>No monthly result is available for this report month and filter set.</b></div></div> : null}
    {!drafts.length ? <div className="report-builder-empty">
      <span>1</span><div><strong>Investigate an outcome</strong><p>Open Investigation, review reliable movements and select the findings that matter.</p></div>
      <span>2</span><div><strong>Add context and an action</strong><p>GT preserves the evidence. The reviewer supplies verified business context.</p></div>
      <span>3</span><div><strong>Approve and return here</strong><p>The report uses only findings explicitly approved for this client and month.</p>
        <Link className="btn" href={investigationHref()}>Review and approve findings in Investigation</Link></div>
    </div> : null}
    {results && drafts.length ? <>
      {!complete ? <section className="report-approval-blocker" role="status">
        <div><span className="report-kicker">Action required</span><h2>The PowerPoint needs at least one approved finding</h2>
          <p>{awaitingApproval
            ? `${awaitingApproval} outcome ${awaitingApproval === 1 ? "has" : "have"} selected evidence awaiting approval.`
            : "Choose an outcome in Investigation, include a reliable finding, add context and an action, then approve it."}</p></div>
        <Link className="btn" href={investigationHref(drafts.find((draft) => draft.status !== "approved") ?? drafts[0])}>Review and approve findings</Link>
      </section> : null}
      <section className="report-deck-toolbar" aria-label="PowerPoint report controls">
        <div><span className="report-kicker">PowerPoint readiness</span><strong>{slides.length} slides · {findings.length} approved finding{findings.length === 1 ? "" : "s"}</strong>
          <p>{complete ? "Only approved evidence is included in the client export." : awaitingApproval ? `${awaitingApproval} reviewed outcome${awaitingApproval === 1 ? " is" : "s are"} still awaiting approval.` : "Approve at least one evidence-backed finding before downloading."}</p></div>
        <button type="button" className="btn" disabled={!complete || exportState === "working"} onClick={download}>{exportState === "working" ? "Generating…" : "Download editable PowerPoint"}</button>
      </section>
      {exportMessage ? <p className={`report-export-message ${exportState}`}>{exportMessage}</p> : null}
      <section className="report-slide-preview" aria-labelledby="report-slide-preview-heading">
        <div className="report-section-head"><div><span className="report-kicker">Client preview</span><h2 id="report-slide-preview-heading">Slide sequence</h2></div><p>Results first, followed by reviewed findings and recommendations.</p></div>
        <div className="report-slide-grid">{slides.map((slide, index) => <article className={`report-slide-card ${slide.kind}`} key={slide.id}>
          <span className="slide-number">{index + 1}</span><small>{slide.section}</small><h3>{slide.title}</h3><p>{slide.subtitle}</p>
          {slide.kind === "results" ? <><div className="slide-kpis">{results.metrics.map((metric) => <span key={metric.key}><b>{metric.value === null ? "—" : metric.value.toLocaleString()}</b>{metric.label}</span>)}</div>
            <div className="slide-mini-trends"><MiniTrend label="Revenue" points={results.revenueHistory} tone="orange"/><MiniTrend label="Spend" points={results.spendHistory} tone="teal"/></div></> : null}
          {slide.kind === "journey" ? <ol>{results.stages.slice(slide.journeyStart ?? 0, (slide.journeyStart ?? 0) + (slide.journeyCount ?? 8)).map((stage) => <li key={stage.key}><span>{stage.label}</span><b>{stage.value === null ? "—" : stage.value.toLocaleString()}</b></li>)}</ol> : null}
          {slide.kind === "finding" && slide.finding ? <div className="slide-finding">
            <div className="slide-finding-bars"><span><i style={{ width: `${Math.max(7, Math.abs(slide.finding.from) / Math.max(Math.abs(slide.finding.from), Math.abs(slide.finding.to), 1) * 100)}%` }}/></span>
              <span><i style={{ width: `${Math.max(7, Math.abs(slide.finding.to) / Math.max(Math.abs(slide.finding.from), Math.abs(slide.finding.to), 1) * 100)}%` }}/></span>
              <b>{slide.finding.deltaPct >= 0 ? "+" : ""}{slide.finding.deltaPct.toFixed(1)}%</b></div>
            <span>{slide.finding.context}</span><em>{slide.finding.recommendation}</em></div> : null}
          {slide.kind === "actions" ? <ol>{findings.slice(slide.actionStart ?? 0, (slide.actionStart ?? 0) + (slide.actionCount ?? 6)).map((finding) => <li key={finding.id}>{finding.recommendation}</li>)}</ol> : null}
        </article>)}</div>
      </section>
      <div className="report-builder-list">{drafts.map((draft) => {
        const selected = draft.findings.filter((finding) => finding.status === "selected").sort((a, b) => a.rank - b.rank);
        return <article className="report-builder-draft" key={`${draft.metricKey}:${draft.filterSignature}`}>
          <header><div><span className="report-kicker">Outcome</span><h2>{draft.metricLabel}</h2></div><span className={`draft-status ${draft.status}`}>{statusLabel[draft.status]}</span></header>
          <div className="report-builder-meta"><span>{selected.length} selected finding{selected.length === 1 ? "" : "s"}</span><span>{draft.expectedVersion ? `Shared v${draft.expectedVersion}` : "Browser draft"}</span><span>{Object.values(draft.filters).filter(Boolean).length ? "Filtered analysis" : "All available data"}</span></div>
          {!selected.length ? <div className="investigation-empty">No finding has been selected in this draft.</div> : <ol className="report-builder-findings">
            {selected.map((finding) => <li key={finding.id}><span className={`importance ${finding.importance}`}>{finding.importance}</span><div><strong>{finding.contributor}</strong>
              <small>{finding.dimension} · {finding.deltaPct >= 0 ? "+" : ""}{finding.deltaPct.toFixed(1)}% · {finding.period}</small>
              {finding.context ? <p><b>Context:</b> {finding.context}</p> : null}{finding.recommendation ? <p><b>Action:</b> {finding.recommendation}</p> : null}</div></li>)}
          </ol>}
          <footer><span>{draft.status === "approved" ? "This approved version can enter the report." : "This outcome remains editable in Investigation."}</span>
            <Link className="btn secondary" href={investigationHref(draft)}>Review or change findings</Link></footer>
        </article>;
      })}</div>
    </> : null}
  </>;
}
