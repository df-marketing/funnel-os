import { NextResponse } from "next/server";
import { getAccess } from "@/lib/auth/access";
import { getDashboard, NO_FILTER, type FilterKey } from "@/lib/funnel/data";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";
import { generateMonthlyReportPptx } from "@/lib/reporting/powerpoint";
import { buildReportResults, validatePresentationPayload } from "@/lib/reporting/report-presentation";
import { sharedDraftToInput, type SharedDraft } from "@/lib/reporting/shared-report-drafts";

export const runtime = "nodejs";
export const maxDuration = 30;

const text = (value: unknown, max = 500) => typeof value === "string" ? value.trim().slice(0, max) : "";
const nullable = (value: unknown) => text(value) || null;
const attribution = (value: unknown): FilterKey["attribution"] =>
  value === "entry_paid" || value === "last_touch" || value === "last_paid" || value === "even_split" ? value : "entry";

function parseRequest(raw: unknown): { clientId?: string; reportMonth?: string; filter?: FilterKey; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "body must be a JSON object" };
  const body = raw as Record<string, unknown>;
  const clientId = text(body.clientId, 120);
  const reportMonth = text(body.reportMonth, 7);
  const filters = body.filters && typeof body.filters === "object" && !Array.isArray(body.filters)
    ? body.filters as Record<string, unknown> : {};
  if (!clientId) return { error: "clientId is required" };
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(reportMonth)) return { error: "reportMonth must be YYYY-MM" };
  return {
    clientId, reportMonth,
    filter: {
      ...NO_FILTER,
      product: nullable(filters.product), channel: nullable(filters.channel), country: nullable(filters.country),
      source: nullable(filters.source), audience: nullable(filters.audience), asset: nullable(filters.asset),
      periods: nullable(filters.periods), attribution: attribution(filters.attribution),
      roundBasis: filters.roundBasis === "event" ? "event" : "acquisition",
    },
  };
}

export async function POST(request: Request) {
  const access = await getAccess();
  if (access.enforced && !access.staff) return NextResponse.json({ ok: false, error: "Staff access is required." }, { status: 403 });
  let raw: unknown;
  try { raw = await request.json(); } catch { return NextResponse.json({ ok: false, error: "body must be JSON" }, { status: 400 }); }
  const input = parseRequest(raw);
  if (!input.clientId || !input.reportMonth || !input.filter) return NextResponse.json({ ok: false, error: input.error }, { status: 400 });

  const db = createAdminClient();
  if (!db) return NextResponse.json({ ok: false, error: MISSING_KEY_MESSAGE }, { status: 503 });
  const dashboard = await getDashboard(input.clientId, "builder", input.filter, access.clientIds);
  const client = dashboard.clients.find((item) => item.client_id === input.clientId);
  if (!client || dashboard.error) return NextResponse.json({ ok: false, error: "The requested report data could not be read." }, { status: 404 });
  const results = buildReportResults({
    clientId: input.clientId, clientName: client.client_name ?? client.client_id,
    currency: client.currency, reportMonth: input.reportMonth, stages: dashboard.stages,
    vocabulary: dashboard.vocabulary, byMonth: dashboard.byMonth, baseline: dashboard.baseline, filter: dashboard.filter,
  });
  if (!results) return NextResponse.json({ ok: false, error: "No monthly result is available for this report scope." }, { status: 409 });

  const { data, error } = await db.from("report_drafts").select("*, report_findings(*)")
    .eq("client_id", input.clientId).eq("report_month", `${input.reportMonth}-01`).eq("status", "approved")
    .order("updated_at", { ascending: false }).order("rank", { referencedTable: "report_findings", ascending: true });
  if (error) return NextResponse.json({ ok: false, error: "Approved report findings could not be read." }, { status: 500 });
  const drafts = ((data ?? []) as SharedDraft[]).map(sharedDraftToInput);
  const parsed = validatePresentationPayload({ results, drafts });
  if (!parsed.results || !parsed.drafts) return NextResponse.json({ ok: false, error: parsed.error }, { status: 409 });

  try {
    const file = await generateMonthlyReportPptx(parsed.results, parsed.drafts);
    const safeClient = parsed.results.clientName.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 80) || "client";
    return new Response(new Uint8Array(file), {
      status: 200,
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "content-disposition": `attachment; filename="${safeClient}-${parsed.results.reportMonth}-report.pptx"`,
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    console.error("report export failed", error instanceof Error ? error.message : "unknown error");
    return NextResponse.json({ ok: false, error: "The PowerPoint could not be generated." }, { status: 500 });
  }
}
