import type { Cut, FilterKey, Stage } from "@/lib/funnel/data";
import type { JourneyVocabulary } from "@/lib/funnel/journey-strip";
import { keepsSpend } from "@/lib/funnel/filters";
import { projectRoundJourney } from "@/lib/funnel/round-journey.mjs";
import { selectMonthlyReport } from "@/lib/funnel/monthly-report";
import { validateDraftInput, type DraftInput, type FindingInput } from "./report-drafts";

export type ReportMetric = {
  key: string; label: string; fmt: string; value: number | null; previous: number | null; deltaPct: number | null;
};
export type ReportHistoryPoint = { key: string; label: string; value: number | null };
export type ReportResults = {
  clientId: string; clientName: string; reportMonth: string; monthLabel: string; previousLabel: string | null;
  currency: string; filters: Record<string, string | null>; metrics: ReportMetric[]; stages: ReportMetric[];
  revenueHistory: ReportHistoryPoint[]; spendHistory: ReportHistoryPoint[]; unavailableStages: string[];
};

const finite = (value: unknown) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const delta = (current: number | null, previous: number | null) => current !== null && previous !== null && previous !== 0
  ? (current - previous) / Math.abs(previous) * 100 : null;

export function buildReportResults(input: {
  clientId: string; clientName: string; currency?: string | null; reportMonth?: string;
  stages: Stage[]; vocabulary: JourneyVocabulary | null; byMonth: Cut[]; baseline: Cut | null; filter: FilterKey;
}): ReportResults | null {
  const selection = selectMonthlyReport(input.byMonth, input.reportMonth, input.baseline);
  if (!selection.selected) return null;
  const projection = projectRoundJourney({
    stages: input.stages.filter((stage) => stage.client_id === input.clientId),
    clientId: input.clientId, vocabulary: input.vocabulary ?? [], sourceKeepsSpend: keepsSpend(input.filter.source),
    baseline: input.baseline, total: null, cuts: input.byMonth,
  });
  const current = projection.cuts.find((cut) => cut.cut_key === selection.selected?.cut_key) ?? null;
  const previous = projection.cuts.find((cut) => cut.cut_key === selection.previous?.cut_key) ?? null;
  const metric = (key: string, label: string, fmt: string): ReportMetric => {
    const value = finite((selection.selected?.m as Record<string, unknown> | undefined)?.[key]);
    const before = finite((selection.previous?.m as Record<string, unknown> | undefined)?.[key]);
    return { key, label, fmt, value, previous: before, deltaPct: delta(value, before) };
  };
  const filters = {
    product: input.filter.product, channel: input.filter.channel, country: input.filter.country,
    source: input.filter.source, audience: input.filter.audience, attribution: input.filter.attribution,
    roundBasis: input.filter.roundBasis, periods: input.filter.periods, asset: input.filter.asset,
  };
  return {
    clientId: input.clientId, clientName: input.clientName,
    reportMonth: selection.selected.cut_key, monthLabel: selection.selected.cut_label,
    previousLabel: selection.previous?.cut_label ?? null, currency: input.currency ?? "SGD", filters,
    metrics: [metric("spend", "Ads spent", "m"), metric("rev", "Recorded revenue", "m"), metric("roas", "Overall ROAS", "d1")],
    stages: projection.choices.map((stage) => {
      const value = finite(current?.m?.[stage.key]); const before = finite(previous?.m?.[stage.key]);
      return { key: stage.key, label: stage.label, fmt: "i", value, previous: before, deltaPct: delta(value, before) };
    }),
    revenueHistory: input.byMonth.map((cut) => ({ key: cut.cut_key, label: cut.cut_label, value: finite(cut.m.rev) })),
    spendHistory: input.byMonth.map((cut) => ({ key: cut.cut_key, label: cut.cut_label, value: finite(cut.m.spend) })),
    unavailableStages: projection.unavailable,
  };
}

export type ReportSlide = {
  id: string; section: string; title: string; subtitle: string; kind: "cover" | "results" | "journey" | "finding" | "actions";
  finding?: FindingInput; findingNumber?: number;
  journeyStart?: number; journeyCount?: number;
  actionStart?: number; actionCount?: number;
};

const filterLabel = (filters: Record<string, string | null>) => Object.entries(filters)
  .filter(([, value]) => value)
  .map(([key, value]) => `${key}: ${value}`)
  .join(" · ");

export function selectedFindings(drafts: DraftInput[], approvedOnly = true) {
  const importance = { high: 0, medium: 1, low: 2 } as const;
  return drafts.filter((draft) => !approvedOnly || draft.status === "approved")
    .flatMap((draft) => draft.findings.filter((finding) => finding.status === "selected")
    .map((finding) => ({ ...finding, metricLabel: draft.metricLabel, metricFmt: draft.metricFmt, filters: draft.filters })))
    .sort((a, b) => importance[a.importance] - importance[b.importance] || a.rank - b.rank);
}

export function buildReportSlides(results: ReportResults, drafts: DraftInput[]): ReportSlide[] {
  const findings = selectedFindings(drafts, true);
  const slides: ReportSlide[] = [
    { id: "cover", section: "Monthly performance report", title: results.clientName, subtitle: results.monthLabel, kind: "cover" },
    { id: "results", section: "Results", title: `${results.monthLabel} results at a glance`, subtitle: results.previousLabel ? `Compared with ${results.previousLabel}` : "First available reporting month", kind: "results" },
  ];
  const journeyPageSize = 8;
  const journeyPages = Math.max(1, Math.ceil(results.stages.length / journeyPageSize));
  for (let page = 0; page < journeyPages; page += 1) slides.push({
    id: `journey-${page + 1}`, section: "Results",
    title: `Movement through the configured customer journey${journeyPages > 1 ? ` (${page + 1} of ${journeyPages})` : ""}`,
    subtitle: "Stage names and order follow the journey configured for this client", kind: "journey",
    journeyStart: page * journeyPageSize, journeyCount: journeyPageSize,
  });
  findings.forEach((finding, index) => slides.push({
    id: `finding-${finding.id}`, section: "Findings", title: `${finding.contributor} moved ${finding.deltaPct >= 0 ? "+" : ""}${finding.deltaPct.toFixed(1)}%`,
    subtitle: `${finding.dimension} evidence for ${finding.metricLabel}${filterLabel(finding.filters) ? ` · ${filterLabel(finding.filters)}` : ""}`,
    kind: "finding", finding, findingNumber: index + 1,
  }));
  const actionPageSize = 6;
  const actionPages = Math.max(1, Math.ceil(findings.length / actionPageSize));
  for (let page = 0; page < actionPages; page += 1) slides.push({
    id: `actions-${page + 1}`, section: "Recommendations",
    title: `Recommended next actions${actionPages > 1 ? ` (${page + 1} of ${actionPages})` : ""}`,
    subtitle: findings.length ? "Actions linked to the reviewed findings" : "No approved findings are available", kind: "actions",
    actionStart: page * actionPageSize, actionCount: actionPageSize,
  });
  return slides;
}

export function validatePresentationPayload(raw: unknown): { results?: ReportResults; drafts?: DraftInput[]; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "body must be a JSON object" };
  const body = raw as { results?: ReportResults; drafts?: DraftInput[] };
  if (!body.results?.clientId || !/^\d{4}-\d{2}$/.test(body.results.reportMonth ?? "")) return { error: "valid report results are required" };
  if (!Array.isArray(body.results.metrics) || !Array.isArray(body.results.stages) || !Array.isArray(body.drafts)) return { error: "results and drafts are required" };
  const parsedDrafts = body.drafts.map((draft) => validateDraftInput(draft));
  if (parsedDrafts.some((draft) => !draft.value)) return { error: parsedDrafts.find((draft) => draft.error)?.error ?? "a draft is invalid" };
  const drafts = parsedDrafts.map((draft) => draft.value as DraftInput);
  if (drafts.length > 20 || drafts.some((draft) => draft.clientId !== body.results?.clientId || draft.reportMonth !== body.results?.reportMonth))
    return { error: "every draft must match the report client and month" };
  const findings = selectedFindings(drafts, true);
  if (!findings.length) return { error: "approve at least one reviewed finding before exporting" };
  if (findings.some((finding) => !finding.context.trim() || !finding.recommendation.trim()))
    return { error: "every selected finding needs context and a recommended action" };
  return { results: body.results, drafts };
}
