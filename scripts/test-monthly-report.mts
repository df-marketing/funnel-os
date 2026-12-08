import assert from "node:assert/strict";
import { monthWindow, selectMonthlyReport } from "../lib/funnel/monthly-report";
import { contributorAnalysis, contributorSeries } from "../lib/funnel/investigation-trends";
import type { Cut } from "../lib/funnel/data";

const cut = (key: string, m: Cut["m"]): Cut => ({ cut_key: key, cut_label: key, cut_sub: null, m });
const months = [
  cut("2026-09", { spend: 100, leads: 20, reach: 1000 }),
  cut("2026-10", { spend: 120, leads: 30, reach: 1600 }),
];

const latest = selectMonthlyReport(months, null, null);
assert.equal(latest.selected?.cut_key, "2026-10");
assert.equal(latest.previous?.cut_key, "2026-09");
assert.ok(latest.significant.some((move) => move.key === "leads"));
assert.ok(!latest.significant.some((move) => move.key === "reach"));

const requested = selectMonthlyReport(months, "2026-09", null);
assert.equal(requested.selected?.cut_key, "2026-09");
assert.equal(requested.previous, null);

const missing = selectMonthlyReport([], null, null);
assert.equal(missing.selected, null);
assert.deepEqual(missing.significant, []);
assert.equal(monthWindow("2026-02"), "2026-02-01..2026-02-28");
assert.equal(monthWindow("2028-02"), "2028-02-01..2028-02-29");
assert.equal(monthWindow("not-a-month"), null);

const history: Cut[] = [
  { cut_key: "r1", cut_label: "Aug round", cut_sub: null, start_date: "2026-08-01", m: { leads: 10 } },
  { cut_key: "r2", cut_label: "Sep round", cut_sub: null, start_date: "2026-09-01", m: { leads: 100 } },
  { cut_key: "r3", cut_label: "Oct round", cut_sub: null, start_date: "2026-10-01", m: { leads: 110 } },
];
const selectedMonthSeries = contributorSeries("round", history, "leads", "2026-10")[0];
assert.equal(Math.round(selectedMonthSeries.spike?.deltaPct ?? 0), 10, "report candidates must use movement into the selected month");
assert.equal(selectedMonthSeries.spike?.period, "Oct round");
assert.notEqual(Math.round(selectedMonthSeries.spike?.deltaPct ?? 0), 900, "an older historical spike must not be promoted into October");
const flatHistory: Cut[] = [
  { cut_key: "r1", cut_label: "Sep round", cut_sub: null, start_date: "2026-09-01", m: { leads: 100 } },
  { cut_key: "r2", cut_label: "Oct round", cut_sub: null, start_date: "2026-10-01", m: { leads: 105 } },
];
assert.equal(contributorSeries("round", flatHistory, "leads", "2026-10")[0].spike, null, "sub-10% movement is context, not a report candidate");

const audienceHistory: Cut[] = [
  { cut_key: "a-r1", cut_label: "Sep round", cut_sub: null, group_key: "broad", group_label: "Broad audience", start_date: "2026-09-01", m: { leads: 100, roas: 2 } },
  { cut_key: "b-r1", cut_label: "Sep round", cut_sub: null, group_key: "tiny", group_label: "Tiny audience", start_date: "2026-09-01", m: { leads: 1, roas: 4 } },
  { cut_key: "a-r2", cut_label: "Oct round", cut_sub: null, group_key: "broad", group_label: "Broad audience", start_date: "2026-10-01", m: { leads: 60, roas: 1 } },
  { cut_key: "b-r2", cut_label: "Oct round", cut_sub: null, group_key: "tiny", group_label: "Tiny audience", start_date: "2026-10-01", m: { leads: 0, roas: 0 } },
];
const additiveAnalysis = contributorAnalysis([
  { key: "audience", label: "Targeting", error: null, cuts: audienceHistory },
], "leads", "2026-10", true);
assert.equal(additiveAnalysis.movements[0].contributor, "Broad audience",
  "a material 100→60 movement must rank above a tiny 1→0 movement even though the tiny movement is −100%");
assert.equal(additiveAnalysis.movements[0].materiality, "high");
assert.equal(additiveAnalysis.movements.find((move) => move.contributor === "Tiny audience")?.materiality, "small");
assert.equal(additiveAnalysis.movements[0].contributionShare, 1);

const rateAnalysis = contributorAnalysis([
  { key: "audience", label: "Targeting", error: null, cuts: audienceHistory },
], "roas", "2026-10", false);
assert.ok(rateAnalysis.movements.every((move) => move.materiality === "directional"),
  "non-additive rates must not be presented as contribution shares");
assert.ok(rateAnalysis.movements.every((move) => move.contributionShare === null));

const newActivityHistory: Cut[] = [
  { cut_key: "a-r1", cut_label: "Sep round", cut_sub: null, group_key: "new", group_label: "New audience", start_date: "2026-09-01", m: { leads: 0 } },
  { cut_key: "a-r2", cut_label: "Oct round", cut_sub: null, group_key: "new", group_label: "New audience", start_date: "2026-10-01", m: { leads: 5 } },
];
const newActivityAnalysis = contributorAnalysis([
  { key: "audience", label: "Targeting", error: null, cuts: newActivityHistory },
], "leads", "2026-10", true);
assert.equal(newActivityAnalysis.movements.length, 0, "zero-to-positive must not become an infinite percentage movement");
assert.equal(newActivityAnalysis.newActivity, 1);

const missingPeriodHistory: Cut[] = [
  { cut_key: "a-r1", cut_label: "Sep round", cut_sub: null, group_key: "a", group_label: "Audience A", start_date: "2026-09-01", m: { leads: 10 } },
  { cut_key: "b-r2", cut_label: "Oct round", cut_sub: null, group_key: "b", group_label: "Audience B", start_date: "2026-10-01", m: { leads: 4 } },
  { cut_key: "a-r3", cut_label: "Nov round", cut_sub: null, group_key: "a", group_label: "Audience A", start_date: "2026-11-01", m: { leads: 20 } },
];
assert.equal(contributorSeries("audience", missingPeriodHistory, "leads", "2026-11")
  .find((series) => series.key === "a")?.spike, null,
"a missing adjacent round must break the comparison rather than bridge from September to November");

const emptyAnalysis = contributorAnalysis([], "leads", "2026-10", true);
assert.deepEqual(emptyAnalysis, { panels: [], movements: [], newActivity: 0 });

console.log("monthly report selection tests passed");
