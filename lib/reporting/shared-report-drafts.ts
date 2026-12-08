import type { DraftInput, DraftStatus, FindingInput } from "./report-drafts";

export type SharedFinding = {
  finding_key: string; rank: number; dimension: string; contributor: string; period_label: string;
  delta_pct: number; from_value: number; to_value: number; review_status: FindingInput["status"];
  importance: FindingInput["importance"]; context: string; recommendation: string;
};

export type SharedDraft = {
  id?: string; client_id: string; report_month: string; metric_key: string; metric_label: string; metric_fmt: string;
  filter_signature: string; filters: Record<string, string | null>; status: DraftStatus; version?: number; updated_at?: string;
  report_findings: SharedFinding[];
};

/** One conversion contract for PostgREST rows used by both the builder and the
 * server export. This prevents preview and download from interpreting the same
 * approved draft differently. */
export const sharedDraftToInput = (draft: SharedDraft): DraftInput => ({
  clientId: draft.client_id, reportMonth: draft.report_month.slice(0, 7), metricKey: draft.metric_key,
  metricLabel: draft.metric_label, metricFmt: draft.metric_fmt, filterSignature: draft.filter_signature,
  filters: draft.filters ?? {}, status: draft.status, expectedVersion: draft.version,
  findings: (draft.report_findings ?? []).map((finding) => ({
    id: finding.finding_key, rank: finding.rank, dimension: finding.dimension, contributor: finding.contributor,
    period: finding.period_label, deltaPct: Number(finding.delta_pct), from: Number(finding.from_value), to: Number(finding.to_value),
    status: finding.review_status, importance: finding.importance, context: finding.context ?? "", recommendation: finding.recommendation ?? "",
  })),
});
