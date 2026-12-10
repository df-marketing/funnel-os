import assert from "node:assert/strict";
import { mergeInvestigationExtraCuts, type InvestigationDimension } from "../lib/funnel/investigation";
import { contributorAnalysis } from "../lib/funnel/investigation-trends";

const dimensions: InvestigationDimension[] = [
  { key: "round", label: "Rounds", error: null, cuts: [
    { cut_key: "0826-01", cut_label: "0826-01", cut_sub: "Jul 31", start_date: "2026-07-31", m: { spend: 100 } },
  ] },
  { key: "source", label: "Source", error: "This history could not be read.", cuts: [] },
  { key: "audience", label: "Targeting / audience", error: null, cuts: [
    { cut_key: "Broad·0826-01", cut_label: "0826-01", cut_sub: "Jul 31", group_key: "Broad", start_date: "2026-07-31", m: { spend: 100 } },
  ] },
];

const merged = mergeInvestigationExtraCuts(dimensions, [
  { dimension: "round", cut_key: "0826-01", cut_label: "0826-01", cut_sub: "Jul 31", start_date: "2026-07-31", m: { startApp: 12 } },
  { dimension: "source", cut_key: "0826-01·Paid Ads", cut_label: "Paid Ads", cut_sub: "Jul 31", group_key: "0826-01", start_date: "2026-07-31", m: { startApp: 12 } },
  { dimension: "audience", cut_key: "Broad·0826-01", cut_label: "0826-01", cut_sub: "Jul 31", group_key: "Broad", start_date: "2026-07-31", m: { startApp: 9 } },
]);

assert.deepEqual(merged[0].cuts[0].m, { spend: 100, startApp: 12 }, "round extras merge without replacing core metrics");
assert.equal(merged[1].cuts.length, 1, "custom-only source cells are added");
assert.equal(merged[1].cuts[0].m.startApp, 12);
assert.equal(merged[1].error, null, "measured custom rows clear a stale core-read error");
assert.deepEqual(merged[2].cuts[0].m, { spend: 100, startApp: 9 }, "audience extras merge at the same cut key");
assert.deepEqual(dimensions[0].cuts[0].m, { spend: 100 }, "input dimensions remain immutable");

const history = mergeInvestigationExtraCuts([{
  key: "audience", label: "Targeting / audience", error: null, cuts: [
    { cut_key: "Broad·0826-01", cut_label: "0826-01", cut_sub: "Jul 31", group_key: "Broad", start_date: "2026-08-01", m: { spend: 100 } },
    { cut_key: "Broad·0826-02", cut_label: "0826-02", cut_sub: "Aug 07", group_key: "Broad", start_date: "2026-08-08", m: { spend: 120 } },
  ],
}], [
  { dimension: "audience", cut_key: "Broad·0826-01", cut_label: "0826-01", cut_sub: "Jul 31", group_key: "Broad", start_date: "2026-08-01", m: { startApp: 10 } },
  { dimension: "audience", cut_key: "Broad·0826-02", cut_label: "0826-02", cut_sub: "Aug 07", group_key: "Broad", start_date: "2026-08-08", m: { startApp: 15 } },
]);
const analysis = contributorAnalysis(history, "startApp", "2026-08", true);
assert.equal(analysis.movements.length, 1, "merged custom metrics produce investigation candidates");
assert.equal(analysis.movements[0].deltaPct, 50);
assert.equal(analysis.movements[0].from, 10);
assert.equal(analysis.movements[0].to, 15);

console.log("custom journey investigation merge: ok");
