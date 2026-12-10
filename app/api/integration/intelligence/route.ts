import { NextResponse } from "next/server";
import { authorizeIntegrationRead, scopedReadStatus } from "@/lib/integration/read-auth";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";
import { broadUtcWindow, reportingDay } from "@/lib/integration/reporting-time";

export const runtime = "nodejs";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Versioned, client-scoped intelligence read for GU. No raw attributes or secrets. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const clientId = url.searchParams.get("clientId")?.trim() ?? "";
  const from = url.searchParams.get("from")?.trim() ?? "";
  const to = url.searchParams.get("to")?.trim() ?? "";
  if (!clientId || !DAY.test(from) || !DAY.test(to) || from > to) {
    return NextResponse.json({ ok: false, code: "invalid_window", error: "clientId, from and to (YYYY-MM-DD) are required." }, { status: 400 });
  }
  const db = createAdminClient();
  if (!db) return NextResponse.json({ ok: false, code: "database_unconfigured", error: MISSING_KEY_MESSAGE }, { status: 503 });
  const access = await authorizeIntegrationRead({ request, db, clientId, capability: "intelligence_read" });
  if (access.code !== "ok") return NextResponse.json({ ok: false, code: access.code }, { status: scopedReadStatus(access.code) });
  const { data: basis } = await db.from("integration_source_bindings").select("reporting_timezone")
    .eq("gt_client_id", clientId).not("reporting_timezone", "is", null).limit(1).maybeSingle();
  const timeZone = basis?.reporting_timezone ?? "UTC";
  const bounds = broadUtcWindow(from, to);
  const { data, error } = await db.from("integration_reporting_records").select(
    "record_id, source_system, source_company_id, record_type, external_id, source_version, observed_at, received_at, effective_from, effective_to, subject_ref, product_ref, segment_ref, campaign_ref, experiment_ref, transaction_ref, metric_ref, status, value, numerator, denominator, unit, currency, basis, withdrawn, backfill, corrects_external_id, corrects_source_version",
  ).eq("gt_client_id", clientId).gte("observed_at", bounds.from).lt("observed_at", bounds.toExclusive).order("received_at", { ascending: false }).limit(5000);
  if (error) return NextResponse.json({ ok: false, code: "read_failed", error: error.message }, { status: 500 });
  const latest = new Map<string, (typeof data)[number]>();
  for (const row of (data ?? []).filter((candidate) => {
    const day = reportingDay(candidate.observed_at, timeZone);
    return day >= from && day <= to;
  })) {
    const key = `${row.source_system}\u0000${row.source_company_id}\u0000${row.external_id}`;
    if (!latest.has(key)) latest.set(key, row);
  }
  const records = [...latest.values()];
  const corrected = new Set(records.filter((row) => row.corrects_external_id).map((row) =>
    `${row.source_system}\u0000${row.source_company_id}\u0000${row.corrects_external_id}`));
  const isActive = (row: (typeof records)[number]) => row.withdrawn !== true &&
    !corrected.has(`${row.source_system}\u0000${row.source_company_id}\u0000${row.external_id}`);
  const activeRecords = records.filter(isActive);
  return NextResponse.json({
    ok: true, version: "1.0", clientId, from, to, reportingTimezone: timeZone, generatedAt: new Date().toISOString(),
    freshness: {
      latestObservedAt: records.map((row) => row.observed_at).sort().at(-1) ?? null,
      latestReceivedAt: records.map((row) => row.received_at).sort().at(-1) ?? null,
      activeRecordCount: activeRecords.length,
      withdrawnRecordCount: records.length - activeRecords.length,
    },
    records: records.map(({ record_id: id, source_version: version, ...row }) => ({ id, version, active: isActive({ record_id: id, source_version: version, ...row }), ...row })),
  });
}
