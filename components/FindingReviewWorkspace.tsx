"use client";

import { useEffect, useMemo, useState } from "react";
import { fmt, labelOf, type Fmt } from "@/lib/funnel/spine";
import { mayTransitionDraft, type DraftStatus, type Importance, type ReviewStatus } from "@/lib/reporting/report-drafts";
import { saveBrowserDraft } from "@/lib/reporting/local-report-drafts";

export type ReviewCandidate = {
  id: string;
  rank: number;
  dimension: string;
  contributor: string;
  deltaPct: number;
  from: number;
  to: number;
  period: string;
  materiality?: "high" | "medium" | "small" | "directional";
  contributionShare?: number | null;
};

type Review = {
  status: ReviewStatus;
  importance: Importance;
  context: string;
  recommendation: string;
};

const EMPTY: Review = {
  status: "unreviewed",
  importance: "medium",
  context: "",
  recommendation: "",
};

const importanceOrder: Record<Importance, number> = { high: 0, medium: 1, low: 2 };

type DraftScope = {
  clientId: string;
  reportMonth: string;
  metricKey: string;
  metricLabel: string;
  metricFmt: string;
  filterSignature: string;
  filters: Record<string, string | null>;
};

export function FindingReviewWorkspace({ candidates, storageKey, draftScope, metricLabel, metricFmt, currency }: {
  candidates: ReviewCandidate[];
  storageKey: string;
  draftScope: DraftScope;
  metricLabel: string;
  metricFmt: Fmt;
  currency?: string | null;
}) {
  const [reviews, setReviews] = useState<Record<string, Review>>({});
  const [filter, setFilter] = useState<"all" | ReviewStatus>("all");
  const [loaded, setLoaded] = useState(false);
  const [draftStatus, setDraftStatus] = useState<DraftStatus>("draft");
  const [savedStatus, setSavedStatus] = useState<DraftStatus | null>(null);
  const [sharedVersion, setSharedVersion] = useState<number | null>(null);
  const [sharedState, setSharedState] = useState<"loading" | "ready" | "saving" | "saved" | "local" | "error">("loading");
  const [sharedMessage, setSharedMessage] = useState("Checking for a shared draft…");

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(storageKey);
      if (saved) setReviews(JSON.parse(saved) as Record<string, Review>);
    } catch {
      // A blocked or malformed browser draft must never block reporting.
    } finally {
      setLoaded(true);
    }
  }, [storageKey]);

  useEffect(() => {
    const params = new URLSearchParams({
      client: draftScope.clientId,
      month: draftScope.reportMonth,
      metric: draftScope.metricKey,
      signature: draftScope.filterSignature,
    });
    const controller = new AbortController();
    fetch(`/api/report-drafts?${params}`, { signal: controller.signal })
      .then(async (response) => ({ response, body: await response.json() }))
      .then(({ response, body }) => {
        if (!response.ok) {
          setSharedState(body.code === "report_schema_missing" ? "local" : "error");
          setSharedMessage(body.code === "report_schema_missing"
            ? "Shared drafts are not installed yet; this review remains safely in this browser."
            : body.error ?? "The shared draft could not be read.");
          return;
        }
        const draft = body.drafts?.[0];
        if (draft) {
          const restored = Object.fromEntries((draft.report_findings ?? []).map((finding: Record<string, unknown>) => [
            String(finding.finding_key),
            {
              status: finding.review_status as ReviewStatus,
              importance: finding.importance as Importance,
              context: String(finding.context ?? ""),
              recommendation: String(finding.recommendation ?? ""),
            } satisfies Review,
          ]));
          setReviews(restored);
          setDraftStatus(draft.status as DraftStatus);
          setSavedStatus(draft.status as DraftStatus);
          setSharedVersion(Number(draft.version) || 1);
          setSharedMessage(`Shared ${draft.status} v${Number(draft.version) || 1} reopened · last saved ${new Date(draft.updated_at).toLocaleString()}`);
        } else {
          setSavedStatus(null); setSharedVersion(null);
          setSharedMessage("No shared draft exists for this exact client, month, outcome and filter set.");
        }
        setSharedState("ready");
      }).catch((error: Error) => {
        if (error.name === "AbortError") return;
        setSharedState("error"); setSharedMessage("The shared draft could not be reached; the browser draft is still available.");
      });
    return () => controller.abort();
  }, [draftScope]);

  useEffect(() => {
    if (!loaded) return;
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(reviews));
      saveBrowserDraft({
        ...draftScope,
        status: draftStatus,
        findings: candidates.map((candidate) => ({ ...candidate, ...reviewOf(candidate.id) })),
      });
    } catch {
      // Reporting stays usable even when private browsing blocks storage.
    }
  }, [loaded, reviews, storageKey, candidates, draftScope, draftStatus]);

  const reviewOf = (id: string) => reviews[id] ?? EMPTY;
  const locked = savedStatus === "approved" && draftStatus === "approved";
  const update = (id: string, patch: Partial<Review>) => !locked && setReviews((current) => ({
    ...current,
    [id]: { ...EMPTY, ...current[id], ...patch },
  }));
  const visible = candidates.filter((candidate) => filter === "all" || reviewOf(candidate.id).status === filter);
  const selected = useMemo(() => candidates.filter((candidate) => reviewOf(candidate.id).status === "selected")
    .sort((a, b) => importanceOrder[reviewOf(a.id).importance] - importanceOrder[reviewOf(b.id).importance] || a.rank - b.rank),
  [candidates, reviews]);
  const counts = candidates.reduce((result, candidate) => {
    result[reviewOf(candidate.id).status] += 1;
    return result;
  }, { unreviewed: 0, selected: 0, excluded: 0 });
  const complete = selected.filter((candidate) => {
    const review = reviewOf(candidate.id);
    return review.context.trim() && review.recommendation.trim();
  }).length;
  const reviewReady = selected.length > 0 && complete === selected.length;
  const saveShared = async (nextStatus: DraftStatus) => {
    if (!mayTransitionDraft(savedStatus, nextStatus)) {
      setSharedState("error"); setSharedMessage("That workflow step is not available from the current saved status."); return;
    }
    if ((nextStatus === "review" || nextStatus === "approved") && !reviewReady) {
      setSharedState("error"); setSharedMessage("Select at least one finding and complete its context and recommended action first."); return;
    }
    setDraftStatus(nextStatus);
    setSharedState("saving"); setSharedMessage("Saving the shared draft…");
    try {
      const response = await fetch("/api/report-drafts", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...draftScope, status: nextStatus, expectedVersion: sharedVersion ?? undefined,
          findings: candidates.map((candidate) => ({ ...candidate, ...reviewOf(candidate.id) })),
        }),
      });
      const body = await response.json();
      if (!response.ok) {
        setSharedState(body.code === "report_schema_missing" ? "local" : "error");
        setSharedMessage(body.code === "report_schema_missing"
          ? "Shared drafts are not installed yet; this review remains safely in this browser."
          : body.error ?? "The shared draft could not be saved.");
        return;
      }
      const version = Number(body.version) || (sharedVersion ?? 0) + 1;
      setSharedVersion(version); setSavedStatus(nextStatus);
      setSharedState("saved"); setSharedMessage(nextStatus === "approved"
        ? `Approved v${version}. It is now available in the Report Builder.`
        : nextStatus === "review" ? `Ready-for-review v${version} saved. Approve it when the evidence and wording are final.`
        : `Draft v${version} saved. It is not included in the client report yet.`);
    } catch {
      setSharedState("error"); setSharedMessage("The shared draft could not be saved; the browser draft remains available.");
    }
  };

  return <section className="finding-review" aria-labelledby="finding-review-heading">
    <div className="report-section-head"><div><span className="report-kicker">Step 3 preparation</span>
      <h2 id="finding-review-heading">Review findings for the monthly report</h2></div>
      <p>{counts.selected} selected · {counts.unreviewed} awaiting review · {counts.excluded} excluded</p></div>
    <div className="finding-review-guide" role="note">
      <strong>Data identifies the movement; a reviewer decides whether it matters.</strong>
      <span>Compare the percentage with its actual {labelOf({ label: metricLabel, fmt: metricFmt }, currency).toLowerCase()} change, then add business context before selecting it.</span>
    </div>
    <div className="shared-draft-bar">
      <div><span className={`shared-state ${sharedState}`}>{sharedState === "saved" ? "Saved" : sharedState}</span>
        <p>{sharedMessage}</p></div>
      {locked ? <button type="button" className="btn secondary" onClick={() => {
        setDraftStatus("draft"); setSharedMessage(`Approved v${sharedVersion ?? 1} remains in history. Save to start a new draft revision.`);
      }}>Start new draft revision</button> : <div className="finding-workflow-actions">
        <button type="button" className="btn secondary" disabled={sharedState === "saving"}
          onClick={() => void saveShared("draft")}>Save draft</button>
        {savedStatus === "review" ? <button type="button" className="btn" disabled={sharedState === "saving" || !reviewReady}
          onClick={() => void saveShared("approved")}>{sharedState === "saving" ? "Saving…" : "Approve findings"}</button>
          : <button type="button" className="btn" disabled={sharedState === "saving" || !reviewReady}
            onClick={() => void saveShared("review")}>{sharedState === "saving" ? "Saving…" : "Send for review"}</button>}
      </div>}
    </div>
    {!reviewReady ? <p className="finding-validation">To continue: include at least one finding, then complete its business context and recommended action.</p> :
      savedStatus === "review" ? <p className="finding-workflow-ready">Review complete. Click <b>Approve findings</b> to make them available in Step 3.</p> :
      <p className="finding-workflow-ready">The selected findings are complete. Click <b>Send for review</b> to continue.</p>}

    {!candidates.length ? <div className="investigation-empty">No reliable adjacent-period movements are available to review for this outcome.</div> : <>
      <div className="finding-review-toolbar" role="tablist" aria-label="Finding review status">
        {(["all", "unreviewed", "selected", "excluded"] as const).map((status) => <button key={status}
          type="button" role="tab" aria-selected={filter === status} onClick={() => setFilter(status)}>
          {status === "all" ? `All ${candidates.length}` : `${status[0].toUpperCase()}${status.slice(1)} ${counts[status]}`}
        </button>)}
      </div>

      <div className="finding-review-list">
        {visible.map((candidate) => {
          const review = reviewOf(candidate.id);
          const change = candidate.to - candidate.from;
          return <article className={`finding-review-card ${review.status}`} key={candidate.id}>
            <div className="finding-evidence">
              <span className="finding-rank">#{candidate.rank}</span>
              <div><small>{candidate.dimension}</small><strong title={candidate.contributor}>{candidate.contributor}</strong>
                <p>{candidate.period} · {fmt(candidate.from, metricFmt) ?? "—"} → {fmt(candidate.to, metricFmt) ?? "—"}
                  <b className={candidate.deltaPct >= 0 ? "up" : "down"}> {candidate.deltaPct >= 0 ? "+" : ""}{candidate.deltaPct.toFixed(1)}%</b></p>
              </div>
              <div className="finding-absolute"><span>Actual change</span>
                <strong>{change >= 0 ? "+" : ""}{fmt(change, metricFmt) ?? "—"}</strong></div>
            </div>

            <details className="finding-explanation">
              <summary>Why was this flagged?</summary>
              <div><span><b>Comparison:</b> two adjacent measured periods</span>
                <span><b>Movement:</b> {Math.abs(candidate.deltaPct).toFixed(1)}%, above GT&apos;s 10% review threshold</span>
                <span><b>Business weight:</b> {candidate.contributionShare === null || candidate.contributionShare === undefined
                  ? candidate.materiality === "directional" ? "Directional rate; contribution share is not additive"
                    : "No positive outcome total was available for a share"
                  : `${(candidate.contributionShare * 100).toFixed(1)}% of the measured outcome within this variable`}</span>
                <span><b>Evidence quality:</b> measured comparison, not proof of causation</span></div>
            </details>

            <div className="finding-decision" aria-label={`Review ${candidate.contributor}`}>
              <button type="button" className="keep" aria-pressed={review.status === "selected"}
                disabled={locked}
                onClick={() => update(candidate.id, { status: review.status === "selected" ? "unreviewed" : "selected" })}>Include in report</button>
              <button type="button" className="exclude" aria-pressed={review.status === "excluded"}
                disabled={locked}
                onClick={() => update(candidate.id, { status: review.status === "excluded" ? "unreviewed" : "excluded" })}>Exclude</button>
              {review.status === "selected" ? <label>Business importance
                <select disabled={locked} value={review.importance} onChange={(event) => update(candidate.id, { importance: event.target.value as Importance })}>
                  <option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option>
                </select></label> : null}
            </div>

            {review.status === "selected" ? <div className="finding-notes">
              <label>Business context <span>Why might this matter? Add known campaign, offer or operational context.</span>
                <textarea disabled={locked} rows={2} value={review.context} onChange={(event) => update(candidate.id, { context: event.target.value })}
                  placeholder="Optional qualitative context — do not present an assumption as fact." /></label>
              <label>Recommended action <span>What should the client consider doing or checking next?</span>
                <textarea disabled={locked} rows={2} value={review.recommendation} onChange={(event) => update(candidate.id, { recommendation: event.target.value })}
                  placeholder="Add a specific, evidence-linked action." /></label>
            </div> : null}
          </article>;
        })}
      </div>

      <section className="report-readiness" aria-labelledby="report-readiness-heading">
        <div><span className="report-kicker">Report readiness</span><h3 id="report-readiness-heading">Selected finding summary</h3></div>
        {!selected.length ? <p>Select at least one evidence-backed finding before preparing the client report.</p> : <>
          <p><b>{selected.length} finding{selected.length === 1 ? "" : "s"} selected.</b> {complete} include both context and a recommended action.</p>
          <ol>{selected.map((candidate) => <li key={candidate.id}><span className={`importance ${reviewOf(candidate.id).importance}`}>{reviewOf(candidate.id).importance}</span>
            <strong>{candidate.contributor}</strong><span>{candidate.dimension} · {candidate.deltaPct >= 0 ? "+" : ""}{candidate.deltaPct.toFixed(1)}%</span></li>)}</ol>
        </>}
      </section>
    </>}

    <p className="finding-storage-note"><b>Safe separation:</b> browser drafts work immediately. Shared saves use dedicated report-review tables and never change GT calculations, imports or source data.</p>
  </section>;
}
