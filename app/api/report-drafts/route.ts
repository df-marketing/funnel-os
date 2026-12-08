import { NextResponse } from "next/server";
import { getAccess } from "@/lib/auth/access";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";
import { isRetryableReportSaveError, validateDraftInput } from "@/lib/reporting/report-drafts";

export const runtime = "nodejs";

const schemaMissing = (message: string) => /report_drafts|report_findings|save_report_draft/i.test(message)
  && /does not exist|schema cache|could not find/i.test(message);
const workflowError = (message: string) => {
  if (/report_version_conflict/i.test(message)) return { code: "report_version_conflict", error: "This report changed after you opened it. Reload the shared draft before saving." };
  if (/report_transition_invalid/i.test(message)) return { code: "report_transition_invalid", error: "That report status change is not allowed. Reopen an approved report as a new draft revision first." };
  if (/report_approval_incomplete/i.test(message)) return { code: "report_approval_incomplete", error: "Approval requires at least one selected finding, each with context and a recommendation." };
  if (/report_client_missing/i.test(message)) return { code: "report_client_missing", error: "That client is not available in GroundTruth." };
  return null;
};

async function staffClient() {
  const access = await getAccess();
  if (access.enforced && !access.staff) return { denied: NextResponse.json({ ok: false, error: "Staff access is required." }, { status: 403 }) };
  const db = createAdminClient();
  if (!db) return { denied: NextResponse.json({ ok: false, error: MISSING_KEY_MESSAGE }, { status: 503 }) };
  return { db, actor: access.userId };
}

export async function GET(request: Request) {
  const gate = await staffClient();
  if (gate.denied) return gate.denied;
  const url = new URL(request.url);
  const clientId = (url.searchParams.get("client") ?? "").trim();
  const month = (url.searchParams.get("month") ?? "").trim();
  const metricKey = (url.searchParams.get("metric") ?? "").trim();
  const signature = url.searchParams.get("signature");
  if (!clientId) return NextResponse.json({ ok: false, error: "client is required" }, { status: 400 });
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return NextResponse.json({ ok: false, error: "month must be YYYY-MM" }, { status: 400 });

  let query = gate.db.from("report_drafts").select("*, report_findings(*)").eq("client_id", clientId);
  if (month) query = query.eq("report_month", `${month}-01`);
  if (metricKey) query = query.eq("metric_key", metricKey);
  if (signature !== null) query = query.eq("filter_signature", signature);
  const { data, error } = await query.order("updated_at", { ascending: false }).order("rank", { referencedTable: "report_findings", ascending: true });
  if (error) return NextResponse.json({ ok: false, code: schemaMissing(error.message) ? "report_schema_missing" : "report_read_failed", error: error.message }, { status: schemaMissing(error.message) ? 503 : 500 });
  return NextResponse.json({ ok: true, drafts: data ?? [] });
}

export async function PUT(request: Request) {
  const gate = await staffClient();
  if (gate.denied) return gate.denied;
  let raw: unknown;
  try { raw = await request.json(); } catch { return NextResponse.json({ ok: false, error: "body must be JSON" }, { status: 400 }); }
  const parsed = validateDraftInput(raw);
  if (!parsed.value) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  const value = parsed.value;
  const payload = {
    p_client_id: value.clientId,
    p_report_month: `${value.reportMonth}-01`,
    p_metric_key: value.metricKey,
    p_metric_label: value.metricLabel,
    p_metric_fmt: value.metricFmt,
    p_filter_signature: value.filterSignature,
    p_filters: value.filters,
    p_status: value.status,
    p_actor: gate.actor,
    p_findings: value.findings,
    p_expected_version: value.expectedVersion ?? null,
  };
  let result = await gate.db.rpc("save_report_draft", payload);
  if (isRetryableReportSaveError(result.error)) result = await gate.db.rpc("save_report_draft", payload);
  const { data, error } = result;
  if (error) {
    const known = workflowError(error.message);
    if (known) return NextResponse.json({ ok: false, ...known }, { status: 409 });
    if (schemaMissing(error.message)) return NextResponse.json({ ok: false, code: "report_schema_missing", error: "Shared report storage has not been activated in this environment." }, { status: 503 });
    if (isRetryableReportSaveError(error)) return NextResponse.json({ ok: false, code: "report_save_busy", error: "The reporting database is busy. Nothing was changed; retry the save in a moment." }, { status: 503 });
    return NextResponse.json({ ok: false, code: "report_save_failed", error: "The shared report could not be saved." }, { status: 500 });
  }
  return NextResponse.json({ ok: true, draftId: data?.draftId ?? data?.draft_id ?? data, version: data?.version ?? null, status: data?.status ?? value.status });
}
