import assert from "node:assert/strict";
import {
  completeJourneySpine, journeyPlotCuts, projectJourneyPeriod,
} from "../lib/funnel/round-journey.mjs";

// FWD-shaped names with synthetic values. This proves the projection is driven
// by configuration, not by a client-specific list embedded in the UI.
const stageNames = [
  "Ad Impressions", "Outbound Clicks", "Start Application", "Submit Health Info",
  "Submit Personal Info", "Submit Details Confirmation", "Submit Declaration", "Purchase",
];
const stageMetrics = [
  "impressions", "clicks", "start_application", "submit_health", "submit_personal",
  "submit_confirm", "submit_declaration", "icare_purchase",
];
const stages = stageNames.map((stage_name, index) => ({
  client_id: "fixture-fwd",
  stage_order: index + 1,
  stage_name,
  stage_slug: `stage-${index + 1}`,
  stage_metric: stageMetrics[index],
  stage_rate_label: null,
  compare_dimension: null,
}));
const customMetrics = stageMetrics.slice(2).map((metric, index) => ({
  metric,
  metric_key: `custom_${index + 1}`,
  client_id: "fixture-fwd",
  source: "ads",
  event_type: null,
  is_core: false,
}));
const month = (key, values) => ({
  cut_key: key,
  cut_label: key,
  cut_sub: "1 round",
  m: values,
});
const august = month("2026-08", {
  spend: 100, impr: 1000, clicks: 80,
  custom_1: 20, custom_2: 10, custom_3: 8, custom_4: 6, custom_5: 4, custom_6: 2,
  reach: 700, ctr: 8, cpm: 100,
});
const september = month("2026-09", {
  spend: 150, impr: 1500, clicks: 0,
  custom_1: 0, custom_2: 0, custom_3: null, custom_4: 3, custom_5: 2, custom_6: 1,
  reach: 900, ctr: 0, cpm: 100,
});
const input = {
  stages: [...stages].reverse(),
  vocabulary: customMetrics,
  clientId: "fixture-fwd",
  sourceKeepsSpend: true,
  baseline: august,
  total: month("TOTAL", { ...august.m, spend: 250, impr: 2500, clicks: 80 }),
  cuts: [august, september],
};
const before = JSON.stringify(input);
const projected = projectJourneyPeriod(input);
assert.deepEqual(projected.choices.map((choice) => choice.label), stageNames,
  "client stage names and order must drive every cadence");
assert.deepEqual(projected.choices.map((choice) => choice.metricKey), [
  "impr", "clicks", ...customMetrics.map((metric) => metric.metric_key),
]);
assert.equal(projected.cuts[0].m[projected.choices[2].key], 20);
assert.equal(projected.cuts[1].m[projected.choices[1].key], 0, "measured zero must remain zero");
assert.equal(projected.cuts[1].m[projected.choices[4].key], null, "missing must remain missing");
assert.equal(JSON.stringify(input), before, "display projection must not mutate imported data");

const spine = [
  { group: "Metrics" },
  { key: "spend", label: "Ads Spent", fmt: "m" },
  { key: "reach", label: "Reach", fmt: "i" },
  { key: "impr", label: "Impressions", fmt: "i" },
  { key: "clicks", label: "Clicks", fmt: "i" },
  { group: "Funnel Metrics" },
  { key: "ctr", label: "CTR", fmt: "p" },
  { group: "Unit Of Economics" },
  { key: "cpm", label: "CPM", fmt: "m" },
];
const table = completeJourneySpine(projected, {
  stages,
  baseline: input.baseline,
  total: input.total,
  cuts: input.cuts,
  spine,
});
assert.deepEqual(table.rows.slice(0, stageNames.length + 2).map((row) =>
  "group" in row ? `group:${row.group}` : row.label), ["group:Metrics", "Ads Spent", ...stageNames]);
assert.ok(table.rows.some((row) => "key" in row && row.key === "reach"),
  "existing calculated reporting rows must remain visible");
assert.ok(table.rows.some((row) => "key" in row && row.key === "ctr"));
assert.ok(table.rows.some((row) => "key" in row && row.key === "cpm"));
assert.ok(!table.rows.some((row) => "key" in row && row.key === "impr"),
  "configured core metrics must not be duplicated under fixed labels");
assert.equal(table.cuts[0].m[projected.choices[2].key], 20);
assert.equal(table.cuts[0].m.reach, 700);
assert.equal(journeyPlotCuts({ ...projected, cuts: table.cuts }, projected.choices[2].key)[0].m.leads, 20);

const organic = projectJourneyPeriod({ ...input, sourceKeepsSpend: false });
assert.equal(organic.cuts[0].m[organic.choices[2].key], null,
  "Meta actions must not leak into an organic-only filter");
assert.match(organic.unavailable.join(" "), /source filter/);

console.log("journey cadence fixtures passed");
