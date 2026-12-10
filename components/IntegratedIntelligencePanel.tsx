import Link from "next/link";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";
import { reportingMonth } from "@/lib/integration/reporting-time";

type Row = {
  record_id: string; source_system: "gu" | "gs"; source_company_id: string;
  record_type: string; external_id: string; source_version: string;
  observed_at: string; received_at: string; subject_ref: string | null;
  product_ref: string | null; segment_ref: string | null; campaign_ref: string | null;
  withdrawn: boolean; backfill: boolean; corrects_external_id: string | null; corrects_source_version: string | null;
  experiment_ref: string | null; transaction_ref: string | null; metric_ref: string | null;
  status: string | null; value: number | null; numerator: number | null; denominator: number | null;
  unit: string | null; currency: string | null; basis: string | null;
};

const label = (value: string) => value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
const shown = (row: Row) => {
  if (row.value === null) return "Not supplied";
  const number = new Intl.NumberFormat("en", { maximumFractionDigits: 2 }).format(row.value);
  return [row.currency, number, row.unit].filter(Boolean).join(" ");
};
const monthLabel = (key: string) => new Intl.DateTimeFormat("en", { month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${key}-01T00:00:00Z`));

export async function IntegratedIntelligencePanel({ clientId, params }: { clientId: string; params: Record<string, string | undefined> }) {
  const db = createAdminClient();
  if (!db) return <div className="notice"><span className="ico">!</span><div><b>Database unavailable.</b><br />{MISSING_KEY_MESSAGE}</div></div>;
  const [recordsResult, basisResult] = await Promise.all([db.from("integration_reporting_records").select(
    "record_id, source_system, source_company_id, record_type, external_id, source_version, observed_at, received_at, subject_ref, product_ref, segment_ref, campaign_ref, experiment_ref, transaction_ref, metric_ref, status, value, numerator, denominator, unit, currency, basis, withdrawn, backfill, corrects_external_id, corrects_source_version",
  ).eq("gt_client_id", clientId).order("received_at", { ascending: false }).limit(5000),
  db.from("integration_source_bindings").select("reporting_timezone").eq("gt_client_id", clientId).not("reporting_timezone", "is", null).limit(1).maybeSingle()]);
  if (recordsResult.error) return <div className="notice"><span className="ico">!</span><div><b>Integrated intelligence is unavailable.</b><br />{recordsResult.error.message}</div></div>;
  const timeZone = basisResult.data?.reporting_timezone ?? "UTC";

  // Latest source version wins for display. Earlier versions remain stored for audit.
  const latest = new Map<string, Row>();
  for (const row of (recordsResult.data ?? []) as Row[]) {
    const key = `${row.source_system}\u0000${row.source_company_id}\u0000${row.external_id}`;
    if (!latest.has(key)) latest.set(key, row);
  }
  const latestRows = [...latest.values()];
  const corrected = new Set(latestRows.filter((row) => row.corrects_external_id).map((row) =>
    `${row.source_system}\u0000${row.source_company_id}\u0000${row.corrects_external_id}`));
  const active = latestRows.filter((row) => !row.withdrawn &&
    !corrected.has(`${row.source_system}\u0000${row.source_company_id}\u0000${row.external_id}`));
  const withdrawnCount = latestRows.length - active.length;
  const months = [...new Set(active.map((row) => reportingMonth(row.observed_at, timeZone)))].sort().reverse();
  const requested = params.intelligenceMonth;
  const month = requested && /^\d{4}-\d{2}$/.test(requested) && months.includes(requested) ? requested : months[0] ?? null;
  const rows = month ? active.filter((row) => reportingMonth(row.observed_at, timeZone) === month) : [];
  const section = (types: string[]) => rows.filter((row) => types.includes(row.record_type));
  const commercial = section(["commercial_measurement", "retention_measurement"]);
  const experiments = section(["experiment_outcome"]);
  const nurture = section(["nurture_outcome"]);
  const acquisition = section(["acquisition_context"]);
  const memberships = section(["segment_membership"]);
  const segmentCounts = [...memberships.reduce((map, row) => {
    if (row.segment_ref && row.subject_ref) map.set(row.segment_ref, (map.get(row.segment_ref) ?? new Set()).add(row.subject_ref));
    return map;
  }, new Map<string, Set<string>>())].map(([segment, subjects]) => ({ segment, count: subjects.size }));
  const href = (nextMonth: string) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value && key !== "intelligenceMonth") query.set(key, value);
    query.set("client", clientId); query.set("view", "intelligence"); query.set("intelligenceMonth", nextMonth);
    return `/?${query}`;
  };
  const latestReceipt = active.map((row) => row.received_at).sort().at(-1) ?? null;

  return <div className="intelligence-pane">
    <div className="pane-head"><h1>Integrated intelligence</h1><p>GU and GS evidence shown alongside GroundTruth context. This staff reference area is separate from the three-step monthly report.</p></div>
    <div className="basis-explainer" role="note"><span className="basis-explainer-label">Outside the monthly report workflow</span>
      <strong>This page is not Step 1, 2 or 3 of the monthly report.</strong>
      <p>It shows versioned measurements published by GroundUp and GroundStream for staff to review. Existing GT imports, calculated metrics and monthly reports remain unchanged; GT does not sum incompatible bases or treat missing evidence as zero.</p></div>
    {!active.length ? <div className="notice info"><span className="ico">?</span><div><b>No integrated reporting evidence has synced for this client.</b><br />Configure and validate the reporting-read connection, enable it, then run the first sync.</div></div> : <>
      <div className="intelligence-status"><span>{active.length} active latest records</span>{withdrawnCount ? <span>{withdrawnCount} withdrawn (audit only)</span> : null}<span>{latestReceipt ? `Last received ${new Date(latestReceipt).toLocaleString()}` : "Never received"}</span><span>{new Set(active.map((row) => row.source_system)).size} connected source(s)</span><span>{timeZone} reporting time</span></div>
      <div className="report-months"><span className="filter-label">Evidence month</span><div className="filter-opts">{months.map((key) => <Link className="filter-opt" aria-pressed={key === month} href={href(key)} key={key}>{monthLabel(key)}</Link>)}</div></div>
      <section className="report-section"><div className="report-section-head"><div><span className="report-kicker">Commercial evidence</span><h2>Revenue, value and retention measurements</h2></div><p>{commercial.length} source-published measurements</p></div>
        <EvidenceRows rows={commercial} empty="No commercial or retention measurements were published for this month." /></section>
      <section className="report-section"><div className="report-section-head"><div><span className="report-kicker">Experiments</span><h2>Versioned outcomes</h2></div><p>Zero and inconclusive outcomes remain visible.</p></div>
        <EvidenceRows rows={experiments} empty="No experiment outcomes were published for this month." /></section>
      <section className="report-section"><div className="report-section-head"><div><span className="report-kicker">Customer intelligence</span><h2>Segments and nurturing outcomes</h2></div><p>Latest version per source record.</p></div>
        {segmentCounts.length ? <div className="intelligence-segments">{segmentCounts.map((item) => <article key={item.segment}><span>{item.segment}</span><strong>{item.count}</strong><small>distinct referenced customers</small></article>)}</div> : null}
        <EvidenceRows rows={nurture} empty="No nurturing outcomes were published for this month." /></section>
      <section className="report-section"><div className="report-section-head"><div><span className="report-kicker">Acquisition context</span><h2>GU-published plans and media evidence</h2></div><p>Linked by stable campaign, product and experiment references.</p></div>
        <EvidenceRows rows={acquisition} empty="No acquisition context was published for this month." /></section>
    </>}
  </div>;
}

function EvidenceRows({ rows, empty }: { rows: Row[]; empty: string }) {
  if (!rows.length) return <p className="dim">{empty}</p>;
  return <div className="intelligence-records">{rows.map((row) => <article key={row.record_id}>
    <div><span className="report-kicker">{label(row.record_type)}</span><h3>{row.metric_ref ?? row.experiment_ref ?? row.segment_ref ?? row.external_id}</h3></div>
    <strong>{shown(row)}</strong>
    <dl>
      {row.status ? <><dt>Status</dt><dd>{row.status}</dd></> : null}
      {row.backfill ? <><dt>Delivery</dt><dd>Historical backfill</dd></> : null}
      {row.corrects_external_id ? <><dt>Correction</dt><dd>{row.corrects_external_id} · v{row.corrects_source_version}</dd></> : null}
      {row.numerator !== null || row.denominator !== null ? <><dt>Evidence</dt><dd>{row.numerator ?? "—"} / {row.denominator ?? "—"}</dd></> : null}
      {row.product_ref ? <><dt>Product</dt><dd>{row.product_ref}</dd></> : null}
      {row.segment_ref ? <><dt>Segment</dt><dd>{row.segment_ref}</dd></> : null}
      {row.campaign_ref ? <><dt>Campaign</dt><dd>{row.campaign_ref}</dd></> : null}
      {row.experiment_ref ? <><dt>Experiment</dt><dd>{row.experiment_ref}</dd></> : null}
      {row.transaction_ref ? <><dt>Transaction</dt><dd>{row.transaction_ref}</dd></> : null}
      {row.basis ? <><dt>Basis</dt><dd>{row.basis}</dd></> : null}
      <dt>Source</dt><dd>{row.source_system.toUpperCase()} · v{row.source_version}</dd>
      <dt>Observed</dt><dd>{new Date(row.observed_at).toLocaleString()}</dd>
    </dl>
  </article>)}</div>;
}
