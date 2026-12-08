import assert from "node:assert/strict";
import JSZip from "jszip";
import { generateMonthlyReportPptx } from "../lib/reporting/powerpoint";
import type { DraftInput } from "../lib/reporting/report-drafts";
import type { ReportResults } from "../lib/reporting/report-presentation";

const results: ReportResults = {
  clientId: "test_client", clientName: "Example Client", reportMonth: "2026-10", monthLabel: "Oct 2026",
  previousLabel: "Sep 2026", currency: "SGD", filters: { product: null, channel: "meta" },
  metrics: [
    { key: "spend", label: "Ads spent", fmt: "m", value: 12500, previous: 11000, deltaPct: 13.636 },
    { key: "rev", label: "Recorded revenue", fmt: "m", value: 42000, previous: 38000, deltaPct: 10.526 },
    { key: "roas", label: "Overall ROAS", fmt: "d1", value: 3.36, previous: 3.45, deltaPct: -2.6 },
  ],
  stages: [
    { key: "journey:1:impressions", label: "Impressions", fmt: "i", value: 240000, previous: 220000, deltaPct: 9.09 },
    { key: "journey:2:leads", label: "Leads", fmt: "i", value: 420, previous: 360, deltaPct: 16.67 },
    { key: "journey:3:sales", label: "Sales", fmt: "i", value: 18, previous: 15, deltaPct: 20 },
  ],
  revenueHistory: [
    { key: "2026-08", label: "Aug 2026", value: 31000 }, { key: "2026-09", label: "Sep 2026", value: 38000 },
    { key: "2026-10", label: "Oct 2026", value: 42000 },
  ],
  spendHistory: [
    { key: "2026-08", label: "Aug 2026", value: 9800 }, { key: "2026-09", label: "Sep 2026", value: 11000 },
    { key: "2026-10", label: "Oct 2026", value: 12500 },
  ], unavailableStages: [],
};
const drafts: DraftInput[] = [{
  clientId: "test_client", reportMonth: "2026-10", metricKey: "journey:3:sales", metricLabel: "Sales", metricFmt: "i",
  filterSignature: "{}", filters: {}, status: "approved", findings: [{
    id: "sales:creative:alpha:oct", rank: 1, dimension: "Creative", contributor: "Creative Alpha", period: "Oct 2026",
    deltaPct: 25, from: 8, to: 10, status: "selected", importance: "high",
    context: "This creative received more spend while sales increased.",
    recommendation: "Run a controlled follow-up test before increasing its budget further.",
  }],
}];

console.log("generating report PowerPoint");
const buffer = await generateMonthlyReportPptx(results, drafts);
console.log("generated report PowerPoint");
assert.ok(buffer.length > 20000, "PowerPoint should contain editable slide content");
assert.equal(buffer.subarray(0, 2).toString(), "PK", "PowerPoint must be an Open XML ZIP package");
const zip = await JSZip.loadAsync(buffer);
const presentation = await zip.file("ppt/presentation.xml")?.async("string");
assert.ok(presentation?.includes("sldId"), "presentation.xml should list slides");
const slideFiles = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
assert.equal(slideFiles.length, 5, "cover, results, journey, one finding and actions should be generated");
const chartFiles = Object.keys(zip.files).filter((name) => /^ppt\/charts\/chart\d+\.xml$/.test(name));
assert.equal(chartFiles.length, 3, "results should contain revenue and spend trends, and the finding should contain a before-and-after chart");
const allSlides = (await Promise.all(slideFiles.map((name) => zip.file(name)?.async("string")))).join("\n");
assert.match(allSlides, /Example Client/);
assert.match(allSlides, /Creative Alpha/);
assert.match(allSlides, /Run a controlled follow-up test/);
assert.match(allSlides, /Prioritised action plan/);
console.log("report PowerPoint generation tests passed");
