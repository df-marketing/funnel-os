import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { runReportingSync } from "@/lib/integration/reporting-sync";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const maxDuration = 60;

const authorized = (request: Request) => {
  const expected = process.env.CRON_SECRET?.trim();
  const received = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!expected) return "unconfigured" as const;
  const a = Buffer.from(expected), b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b) ? "ok" as const : "unauthorized" as const;
};

/** Background reporting reads. Streams are atomically leased by the database. */
export async function GET(request: Request) {
  const access = authorized(request);
  if (access === "unconfigured") return NextResponse.json({ ok: false, code: "cron_unconfigured" }, { status: 503 });
  if (access !== "ok") return NextResponse.json({ ok: false, code: "unauthorized" }, { status: 401 });
  const db = createAdminClient();
  if (!db) return NextResponse.json({ ok: false, code: "database_unconfigured", error: MISSING_KEY_MESSAGE }, { status: 503 });
  const { data, error } = await db.rpc("claim_integration_reporting_streams", { p_limit: 10 });
  if (error) return NextResponse.json({ ok: false, code: "claim_failed", error: error.message }, { status: 500 });
  const results = [];
  for (const stream of data ?? []) results.push(await runReportingSync({
    db,
    sourceSystem: stream.source_system,
    sourceCompanyId: stream.source_company_id,
    clientId: stream.gt_client_id,
    leaseToken: stream.lease_token,
  }));
  return NextResponse.json({
    ok: results.every((result) => result.ok), claimed: results.length,
    synced: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
    results: results.map(({ error: detail, ...result }) => ({ ...result, detail: detail ?? null })),
  });
}
