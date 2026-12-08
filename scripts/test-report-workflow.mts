import assert from "node:assert/strict";
import { isRetryableReportSaveError, mayTransitionDraft, validateDraftInput, type DraftInput } from "../lib/reporting/report-drafts";
import { buildReportSlides, validatePresentationPayload, type ReportResults } from "../lib/reporting/report-presentation";

const finding = {
  id: "rounds:test", rank: 1, dimension: "Rounds", contributor: "Test variant", period: "Sep → Oct",
  deltaPct: 25, from: 80, to: 100, status: "selected" as const, importance: "high" as const,
  context: "Verified campaign context.", recommendation: "Continue the controlled test.",
};
const draft = (status: DraftInput["status"]): DraftInput => ({
  clientId: "test_client", reportMonth: "2026-10", metricKey: "leads", metricLabel: "Leads", metricFmt: "i",
  filterSignature: "{}", filters: {}, status, findings: [finding],
});
const results: ReportResults = {
  clientId: "test_client", clientName: "Test Client", reportMonth: "2026-10", monthLabel: "Oct 2026",
  previousLabel: "Sep 2026", currency: "SGD", filters: {}, metrics: [], stages: [], revenueHistory: [],
  spendHistory: [], unavailableStages: [],
};

assert.equal(validateDraftInput({ ...draft("draft"), expectedVersion: 2 }).value?.expectedVersion, 2);
assert.match(validateDraftInput({ ...draft("draft"), expectedVersion: 0 }).error ?? "", /positive integer/);
assert.equal(validateDraftInput({ ...draft("approved"), findings: [{ ...finding, context: "" }] }).value, undefined);

assert.equal(mayTransitionDraft(null, "draft"), true);
assert.equal(mayTransitionDraft(null, "approved"), false);
assert.equal(mayTransitionDraft("draft", "approved"), false);
assert.equal(mayTransitionDraft("review", "approved"), true);
assert.equal(mayTransitionDraft("approved", "approved"), false);
assert.equal(mayTransitionDraft("approved", "draft"), true);
assert.equal(isRetryableReportSaveError({ code: "57014", message: "canceling statement due to statement timeout" }), true);
assert.equal(isRetryableReportSaveError({ code: "23505", message: "duplicate key" }), false);

assert.match(validatePresentationPayload({ results, drafts: [draft("review")] }).error ?? "", /approve/i);
assert.equal(validatePresentationPayload({ results, drafts: [draft("approved")] }).error, undefined);

const manyFindings = Array.from({ length: 13 }, (_, index) => ({
  ...finding, id: `finding-${index}`, rank: index + 1, contributor: `Contributor ${index + 1}`,
}));
const longDraft: DraftInput = {
  ...draft("approved"), filters: { source: "META" }, findings: manyFindings,
};
const longResults: ReportResults = {
  ...results,
  stages: Array.from({ length: 17 }, (_, index) => ({
    key: `stage-${index}`, label: `Stage ${index + 1}`, fmt: "i", value: index, previous: index - 1, deltaPct: 1,
  })),
};
const slides = buildReportSlides(longResults, [longDraft]);
assert.deepEqual(slides.filter((slide) => slide.kind === "journey").map((slide) => slide.journeyStart), [0, 8, 16]);
assert.deepEqual(slides.filter((slide) => slide.kind === "actions").map((slide) => slide.actionStart), [0, 6, 12]);
assert.match(slides.find((slide) => slide.kind === "finding")?.subtitle ?? "", /source: META/);

console.log("report workflow tests passed");
