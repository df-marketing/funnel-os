export const DRAFT_STATUSES = ["draft", "review", "approved"] as const;
export const REVIEW_STATUSES = ["unreviewed", "selected", "excluded"] as const;
export const IMPORTANCE = ["high", "medium", "low"] as const;

export type DraftStatus = typeof DRAFT_STATUSES[number];
export type ReviewStatus = typeof REVIEW_STATUSES[number];
export type Importance = typeof IMPORTANCE[number];

export type FindingInput = {
  id: string;
  rank: number;
  dimension: string;
  contributor: string;
  period: string;
  deltaPct: number;
  from: number;
  to: number;
  status: ReviewStatus;
  importance: Importance;
  context: string;
  recommendation: string;
};

export type DraftInput = {
  clientId: string;
  reportMonth: string;
  metricKey: string;
  metricLabel: string;
  metricFmt: string;
  filterSignature: string;
  filters: Record<string, string | null>;
  status: DraftStatus;
  /** Shared-storage version used to refuse silent concurrent overwrites. */
  expectedVersion?: number;
  findings: FindingInput[];
};

export function mayTransitionDraft(current: DraftStatus | null, next: DraftStatus): boolean {
  if (current === null) return next === "draft" || next === "review";
  if (current === "draft") return next === "draft" || next === "review";
  if (current === "review") return next === "draft" || next === "review" || next === "approved";
  // An approved snapshot is retained in version history. Reopening it creates a
  // new draft revision; it cannot be silently replaced by another approval.
  return next === "draft";
}

/** PostgreSQL cancels a statement atomically when the timeout is reached, so
 * the server route may retry this one idempotent, version-checked save once. */
export function isRetryableReportSaveError(error: { code?: string; message?: string } | null | undefined): boolean {
  return error?.code === "57014" || /canceling statement due to statement timeout/i.test(error?.message ?? "");
}

const text = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;

export function validateDraftInput(raw: unknown): { value?: DraftInput; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "body must be a JSON object" };
  const body = raw as Record<string, unknown>;
  const clientId = text(body.clientId, 120);
  const reportMonth = text(body.reportMonth, 7);
  const metricKey = text(body.metricKey, 160);
  const metricLabel = text(body.metricLabel, 160);
  const metricFmt = text(body.metricFmt, 20);
  const filterSignature = text(body.filterSignature, 1000);
  const expectedVersion = body.expectedVersion === undefined || body.expectedVersion === null
    ? undefined : Number(body.expectedVersion);
  if (!clientId) return { error: "clientId is required" };
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(reportMonth)) return { error: "reportMonth must be YYYY-MM" };
  if (!metricKey || !metricLabel || !metricFmt) return { error: "metricKey, metricLabel and metricFmt are required" };
  if (!filterSignature) return { error: "filterSignature is required" };
  if (expectedVersion !== undefined && (!Number.isInteger(expectedVersion) || expectedVersion < 1)) {
    return { error: "expectedVersion must be a positive integer" };
  }
  if (!DRAFT_STATUSES.includes(body.status as DraftStatus)) return { error: "status must be draft, review or approved" };
  if (!Array.isArray(body.findings) || body.findings.length > 50) return { error: "findings must contain at most 50 rows" };

  const findings: FindingInput[] = [];
  for (const [index, rawFinding] of body.findings.entries()) {
    if (!rawFinding || typeof rawFinding !== "object") return { error: `finding ${index + 1} is invalid` };
    const finding = rawFinding as Record<string, unknown>;
    const row: FindingInput = {
      id: text(finding.id, 500),
      rank: Number(finding.rank),
      dimension: text(finding.dimension, 160),
      contributor: text(finding.contributor, 500),
      period: text(finding.period, 160),
      deltaPct: finite(finding.deltaPct) ?? Number.NaN,
      from: finite(finding.from) ?? Number.NaN,
      to: finite(finding.to) ?? Number.NaN,
      status: finding.status as ReviewStatus,
      importance: finding.importance as Importance,
      context: text(finding.context, 4000),
      recommendation: text(finding.recommendation, 4000),
    };
    if (!row.id || !row.dimension || !row.contributor || !row.period || !Number.isInteger(row.rank) || row.rank < 1
      || !Number.isFinite(row.deltaPct) || !Number.isFinite(row.from) || !Number.isFinite(row.to)
      || !REVIEW_STATUSES.includes(row.status) || !IMPORTANCE.includes(row.importance)) {
      return { error: `finding ${index + 1} has an invalid evidence or review field` };
    }
    findings.push(row);
  }
  const filters = body.filters && typeof body.filters === "object" && !Array.isArray(body.filters)
    ? Object.fromEntries(Object.entries(body.filters as Record<string, unknown>).map(([key, value]) => [key, value === null ? null : text(value, 500)]))
    : {};
  const status = body.status as DraftStatus;
  const selected = findings.filter((finding) => finding.status === "selected");
  if (status === "approved" && (!selected.length || selected.some((finding) => !finding.context || !finding.recommendation))) {
    return { error: "an approved report needs at least one selected finding, each with context and a recommendation" };
  }
  return { value: { clientId, reportMonth, metricKey, metricLabel, metricFmt, filterSignature, filters, status, expectedVersion, findings } };
}
