import PptxGenJS from "pptxgenjs";
import { buildReportSlides, selectedFindings, type ReportResults } from "./report-presentation";
import type { DraftInput, FindingInput } from "./report-drafts";

const C = {
  ink: "17262D", charcoal: "26363D", muted: "667980", pale: "F4F7F8", orange: "F47942",
  orangeSoft: "FFF1E9", teal: "167A86", green: "238B68", red: "C95151", white: "FFFFFF", line: "D9E3E6",
};
const FONT = "Arial";
const SHAPE = {
  line: "line" as PptxGenJS.ShapeType, rect: "rect" as PptxGenJS.ShapeType,
  roundRect: "roundRect" as PptxGenJS.ShapeType, ellipse: "ellipse" as PptxGenJS.ShapeType,
};

const numeric = (value: number | null, fmt: string, currency: string) => {
  if (value === null) return "—";
  if (fmt === "m") return `${currency} ${value.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (fmt === "d1") return value.toFixed(1);
  return value.toLocaleString("en", { maximumFractionDigits: 1 });
};
const deltaText = (value: number | null) => value === null ? "No prior comparison" : `${value >= 0 ? "+" : ""}${value.toFixed(1)}% vs prior month`;
const scopeText = (results: ReportResults) => {
  const active = Object.entries(results.filters).filter(([, value]) => value).map(([key, value]) => `${key}: ${value}`);
  return active.length ? active.join("  |  ") : "All available data for this client";
};
const trend = (points: ReportResults["revenueHistory"], limit = 8) => points.filter((point) => point.value !== null).slice(-limit);

function addChrome(slide: PptxGenJS.Slide, section: string) {
  slide.background = { color: C.white };
  slide.addShape(SHAPE.rect, { x: 0, y: 0, w: 0.12, h: 7.5, fill: { color: C.orange }, line: { color: C.orange } });
  slide.addText("GroundTruth", { x: 0.55, y: 0.22, w: 1.7, h: 0.28, fontFace: FONT, fontSize: 11, bold: true, color: C.ink, margin: 0 });
  slide.addText(section.toUpperCase(), { x: 10.15, y: 0.22, w: 2.55, h: 0.26, fontFace: FONT, fontSize: 8.5, color: C.orange, align: "right", charSpacing: 1.4, margin: 0 });
  slide.addShape(SHAPE.line, { x: 0.55, y: 0.62, w: 12.2, h: 0, line: { color: C.line, width: 1 } });
}

function addTitle(slide: PptxGenJS.Slide, title: string, subtitle: string) {
  slide.addText(title, { x: 0.65, y: 0.82, w: 11.95, h: 0.46, fontFace: FONT, fontSize: 25, bold: true, color: C.ink, margin: 0, breakLine: false });
  slide.addText(subtitle, { x: 0.65, y: 1.34, w: 11.85, h: 0.32, fontFace: FONT, fontSize: 11.5, color: C.muted, margin: 0 });
}

function addPanelHeading(slide: PptxGenJS.Slide, text: string, x: number, y: number, w: number) {
  slide.addText(text, { x, y, w, h: 0.24, fontFace: FONT, fontSize: 11, bold: true, color: C.charcoal, margin: 0 });
  slide.addShape(SHAPE.line, { x, y: y + 0.3, w, h: 0, line: { color: C.line, width: 1 } });
}

function addSource(slide: PptxGenJS.Slide, text = "Source: GroundTruth calculated metrics and reviewer-approved findings") {
  slide.addText(text, { x: 0.65, y: 7.05, w: 10.95, h: 0.2, fontFace: FONT, fontSize: 7.5, italic: true, color: C.muted, margin: 0 });
}

function addMetricCard(slide: PptxGenJS.Slide, metric: ReportResults["metrics"][number], index: number, currency: string) {
  const x = 0.68 + index * 4.05;
  const positive = metric.deltaPct !== null && metric.deltaPct >= 0;
  slide.addShape(SHAPE.roundRect, {
    x, y: 1.93, w: 3.7, h: 1.35, rectRadius: 0.05,
    fill: { color: index === 1 ? C.orangeSoft : C.pale }, line: { color: index === 1 ? "F7C5AB" : C.line, width: 1 },
  });
  slide.addText(metric.label, { x: x + 0.22, y: 2.13, w: 3.15, h: 0.22, fontFace: FONT, fontSize: 10, color: C.muted, margin: 0 });
  slide.addText(numeric(metric.value, metric.fmt, currency), { x: x + 0.22, y: 2.45, w: 3.18, h: 0.36, fontFace: FONT, fontSize: 20, bold: true, color: C.ink, margin: 0 });
  slide.addText(deltaText(metric.deltaPct), { x: x + 0.22, y: 2.94, w: 3.1, h: 0.19, fontFace: FONT, fontSize: 8.5, color: metric.deltaPct === null ? C.muted : positive ? C.green : C.red, margin: 0 });
}

function addTrendPanel(pptx: PptxGenJS, slide: PptxGenJS.Slide, input: {
  title: string; points: ReportResults["revenueHistory"]; x: number; y: number; w: number; h: number; color: string; currency: string;
}) {
  addPanelHeading(slide, input.title, input.x, input.y, input.w);
  const points = trend(input.points);
  if (points.length < 2) {
    slide.addText("At least two measured months are needed for this trend.", { x: input.x + 0.08, y: input.y + 0.85, w: input.w - 0.16, h: 0.45, fontFace: FONT, fontSize: 13, color: C.muted, align: "center", margin: 0 });
    return;
  }
  slide.addChart(pptx.ChartType.line, [{ name: input.title, labels: points.map((point) => point.label), values: points.map((point) => point.value ?? 0) }], {
    x: input.x, y: input.y + 0.42, w: input.w, h: input.h - 0.42,
    showTitle: false, showLegend: false, showValue: false,
    catAxisLabelFontFace: FONT, catAxisLabelFontSize: 8, valAxisLabelFontFace: FONT, valAxisLabelFontSize: 8,
    chartColors: [input.color], lineSize: 2.5, showValAxisTitle: false, showCatAxisTitle: false,
    valGridLine: { color: C.line, size: 1 },
  });
  const latest = points.at(-1)?.value ?? null;
  slide.addText(`Latest: ${numeric(latest, "m", input.currency)}`, { x: input.x + input.w - 2.55, y: input.y + 0.03, w: 2.5, h: 0.18, fontFace: FONT, fontSize: 8, bold: true, color: input.color, align: "right", margin: 0 });
}

function addFindingEvidence(pptx: PptxGenJS, slide: PptxGenJS.Slide, finding: FindingInput & { metricLabel?: string; metricFmt?: string }, currency: string) {
  const change = finding.to - finding.from;
  const metricFmt = finding.metricFmt ?? "i";
  const movementColor = finding.deltaPct >= 0 ? C.green : C.red;
  addPanelHeading(slide, `${finding.metricLabel ?? "Outcome"} movement`, 0.72, 1.95, 5.65);
  slide.addChart(pptx.ChartType.bar, [{ name: finding.metricLabel ?? "Outcome", labels: ["Previous", "Current"], values: [finding.from, finding.to] }], {
    x: 0.72, y: 2.38, w: 5.65, h: 2.55, showTitle: false, showLegend: false,
    showValue: true, chartColors: [C.orange],
    catAxisLabelFontFace: FONT, catAxisLabelFontSize: 11, valAxisLabelFontFace: FONT, valAxisLabelFontSize: 9,
    dataLabelColor: C.ink, dataLabelPosition: "outEnd", dataLabelFormatCode: "#,##0.##",
    showCatAxisTitle: false, showValAxisTitle: false, valGridLine: { color: C.line, size: 1 },
  });
  slide.addText(`${finding.deltaPct >= 0 ? "+" : ""}${finding.deltaPct.toFixed(1)}%`, { x: 0.78, y: 5.15, w: 1.7, h: 0.48, fontFace: FONT, fontSize: 27, bold: true, color: movementColor, margin: 0 });
  slide.addText(`${numeric(finding.from, metricFmt, currency)} to ${numeric(finding.to, metricFmt, currency)}\nActual change ${change >= 0 ? "+" : ""}${numeric(change, metricFmt, currency)}`, {
    x: 2.48, y: 5.12, w: 3.75, h: 0.7, fontFace: FONT, fontSize: 11, color: C.charcoal, margin: 0, breakLine: false,
  });
  slide.addText(`${finding.period}  |  ${finding.importance.toUpperCase()} IMPORTANCE`, { x: 0.78, y: 5.92, w: 5.45, h: 0.2, fontFace: FONT, fontSize: 8.5, color: C.muted, charSpacing: 0.6, margin: 0 });

  slide.addShape(SHAPE.roundRect, { x: 6.72, y: 1.95, w: 5.82, h: 2.05, rectRadius: 0.05, fill: { color: C.pale }, line: { color: C.line } });
  slide.addText("What contributed", { x: 7.02, y: 2.22, w: 2.2, h: 0.25, fontFace: FONT, fontSize: 11, bold: true, color: C.orange, margin: 0 });
  slide.addText(finding.context, { x: 7.02, y: 2.65, w: 5.17, h: 1.0, fontFace: FONT, fontSize: 15, color: C.ink, valign: "middle", margin: 0.01, breakLine: false });
  slide.addShape(SHAPE.roundRect, { x: 6.72, y: 4.25, w: 5.82, h: 2.05, rectRadius: 0.05, fill: { color: C.orangeSoft }, line: { color: "F7C5AB", width: 1 } });
  slide.addText("Recommended next action", { x: 7.02, y: 4.52, w: 2.7, h: 0.25, fontFace: FONT, fontSize: 11, bold: true, color: C.orange, margin: 0 });
  slide.addText(finding.recommendation, { x: 7.02, y: 4.95, w: 5.17, h: 1.0, fontFace: FONT, fontSize: 15, color: C.ink, valign: "middle", margin: 0.01, breakLine: false });
}

export async function generateMonthlyReportPptx(results: ReportResults, drafts: DraftInput[]): Promise<Buffer> {
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.author = "GroundTruth";
  pptx.subject = `${results.clientName} monthly performance report`;
  pptx.title = `${results.clientName} — ${results.monthLabel}`;
  pptx.company = "DriveFunnels";
  pptx.theme = { headFontFace: FONT, bodyFontFace: FONT };
  pptx.defineSlideMaster({
    title: "GT_BODY", background: { color: C.white }, objects: [],
    slideNumber: { x: 12.2, y: 7.12, w: 0.5, h: 0.2, color: C.muted, fontFace: FONT, fontSize: 8 },
  });
  const slides = buildReportSlides(results, drafts);
  const findings = selectedFindings(drafts);

  for (const [index, model] of slides.entries()) {
    const slide = pptx.addSlide(index === 0 ? undefined : "GT_BODY");
    if (model.kind === "cover") {
      slide.background = { color: "FAFBFB" };
      slide.addShape(SHAPE.rect, { x: 9.25, y: 0, w: 4.08, h: 7.5, fill: { color: C.orange }, line: { color: C.orange } });
      slide.addShape(SHAPE.line, { x: 8.7, y: 1.08, w: 0, h: 5.35, line: { color: C.ink, width: 2 } });
      slide.addText("MONTHLY PERFORMANCE REPORT", { x: 0.8, y: 1.08, w: 6.9, h: 0.3, fontFace: FONT, fontSize: 11, bold: true, color: C.orange, charSpacing: 1.6, margin: 0 });
      slide.addText(results.clientName, { x: 0.8, y: 1.72, w: 7.4, h: 1.22, fontFace: FONT, fontSize: 36, bold: true, color: C.ink, margin: 0, valign: "middle", breakLine: false });
      slide.addText(results.monthLabel, { x: 0.8, y: 3.2, w: 6.4, h: 0.43, fontFace: FONT, fontSize: 19, color: C.charcoal, margin: 0 });
      slide.addText("Results, reviewed findings and recommended actions", { x: 0.8, y: 3.93, w: 7.0, h: 0.4, fontFace: FONT, fontSize: 14, color: C.muted, margin: 0 });
      slide.addText(scopeText(results), { x: 0.8, y: 5.02, w: 7.45, h: 0.48, fontFace: FONT, fontSize: 10, color: C.muted, margin: 0, breakLine: false });
      slide.addText("GroundTruth", { x: 0.8, y: 6.72, w: 2, h: 0.3, fontFace: FONT, fontSize: 12, bold: true, color: C.ink, margin: 0 });
      slide.addText("RESULTS\nINVESTIGATE\nREPORT", { x: 9.75, y: 4.6, w: 2.8, h: 1.55, fontFace: FONT, fontSize: 15, bold: true, color: C.white, breakLine: false, margin: 0, paraSpaceAfter: 8 });
      continue;
    }
    addChrome(slide, model.section);
    addTitle(slide, model.title, model.subtitle);
    if (model.kind === "results") {
      results.metrics.forEach((metric, metricIndex) => addMetricCard(slide, metric, metricIndex, results.currency));
      addTrendPanel(pptx, slide, { title: "Recorded revenue by month", points: results.revenueHistory, x: 0.68, y: 3.62, w: 5.65, h: 2.72, color: C.orange, currency: results.currency });
      addTrendPanel(pptx, slide, { title: "Advertising spend by month", points: results.spendHistory, x: 6.83, y: 3.62, w: 5.65, h: 2.72, color: C.teal, currency: results.currency });
      slide.addText(scopeText(results), { x: 0.68, y: 6.66, w: 11.3, h: 0.18, fontFace: FONT, fontSize: 7.5, color: C.muted, margin: 0 });
    }
    if (model.kind === "journey") {
      const start = model.journeyStart ?? 0;
      const rows = results.stages.slice(start, start + (model.journeyCount ?? 8));
      const header: PptxGenJS.TableRow = [
        { text: "#", options: { bold: true, color: C.white, fill: { color: C.ink }, align: "center" } },
        { text: "Configured journey stage", options: { bold: true, color: C.white, fill: { color: C.ink } } },
        { text: results.monthLabel, options: { bold: true, color: C.white, fill: { color: C.ink }, align: "right" } },
        { text: "Change vs prior month", options: { bold: true, color: C.white, fill: { color: C.ink }, align: "right" } },
      ];
      const bodyRows: PptxGenJS.TableRow[] = rows.map((stage, rowIndex) => {
        const fill = { color: rowIndex % 2 ? C.white : C.pale };
        return [
          { text: String(start + rowIndex + 1), options: { align: "center", color: C.orange, bold: true, fill } },
          { text: stage.label, options: { fill } },
          { text: numeric(stage.value, stage.fmt, results.currency), options: { align: "right", bold: true, fill } },
          { text: deltaText(stage.deltaPct), options: { align: "right", color: stage.deltaPct !== null && stage.deltaPct < 0 ? C.red : C.green, fill } },
        ];
      });
      const data: PptxGenJS.TableRow[] = [header, ...bodyRows];
      slide.addTable(data, {
        x: 0.72, y: 1.94, w: 11.8, h: 4.72, border: { color: C.line, pt: 0.7 },
        fill: { color: C.white }, color: C.ink, fontFace: FONT, fontSize: 11.5, margin: 0.1,
        rowH: 0.4, colW: [0.6, 5.45, 2.35, 3.4], bold: false,
      });
      if (results.unavailableStages.length) slide.addText(`${results.unavailableStages.length} configured stage measurement${results.unavailableStages.length === 1 ? " is" : "s are"} unavailable under the current mapping or filters.`, { x: 0.72, y: 6.68, w: 9.8, h: 0.18, fontFace: FONT, fontSize: 7.5, color: C.red, margin: 0 });
    }
    if (model.kind === "finding" && model.finding) addFindingEvidence(pptx, slide, model.finding, results.currency);
    if (model.kind === "actions") {
      const start = model.actionStart ?? 0;
      const actions = findings.slice(start, start + (model.actionCount ?? 6));
      addPanelHeading(slide, "Prioritised action plan", 0.72, 1.92, 11.8);
      actions.forEach((finding, actionIndex) => {
        const y = 2.4 + actionIndex * 0.68;
        const fill = actionIndex % 2 ? C.white : C.pale;
        slide.addShape(SHAPE.rect, { x: 0.72, y, w: 11.8, h: 0.58, fill: { color: fill }, line: { color: C.line, width: 0.5 } });
        slide.addShape(SHAPE.ellipse, { x: 0.92, y: y + 0.1, w: 0.36, h: 0.36, fill: { color: finding.importance === "high" ? C.red : finding.importance === "medium" ? C.orange : C.teal }, line: { color: C.white, transparency: 100 } });
        slide.addText(String(start + actionIndex + 1), { x: 0.92, y: y + 0.185, w: 0.36, h: 0.13, fontFace: FONT, fontSize: 7.5, bold: true, align: "center", color: C.white, margin: 0 });
        slide.addText(finding.recommendation, { x: 1.48, y: y + 0.08, w: 7.55, h: 0.24, fontFace: FONT, fontSize: 12.5, color: C.ink, margin: 0, breakLine: false });
        slide.addText(`${finding.contributor}  |  ${finding.dimension}`, { x: 1.48, y: y + 0.36, w: 7.3, h: 0.14, fontFace: FONT, fontSize: 7.5, color: C.muted, margin: 0 });
        slide.addText(`${finding.deltaPct >= 0 ? "+" : ""}${finding.deltaPct.toFixed(1)}%`, { x: 9.55, y: y + 0.15, w: 1.0, h: 0.23, fontFace: FONT, fontSize: 13, bold: true, color: finding.deltaPct >= 0 ? C.green : C.red, align: "right", margin: 0 });
        slide.addText(finding.importance.toUpperCase(), { x: 10.77, y: y + 0.18, w: 1.38, h: 0.18, fontFace: FONT, fontSize: 8, bold: true, color: C.muted, align: "right", margin: 0 });
      });
      if (!actions.length) slide.addText("No reviewed recommendation is available for this month.", { x: 0.75, y: 2.55, w: 8, h: 0.4, fontFace: FONT, fontSize: 18, color: C.muted, margin: 0 });
    }
    addSource(slide);
  }
  const output = await pptx.write({ outputType: "nodebuffer" });
  return Buffer.isBuffer(output) ? output : Buffer.from(output as ArrayBuffer);
}
