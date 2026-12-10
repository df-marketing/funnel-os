import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";
import { integrationSecretHash, INTEGRATION_SOURCES, type IntegrationSource } from "@/lib/integration/managed-connections";

export const runtime = "nodejs";

function sameSecret(expected: string, received: string) {
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  const candidate = left.length === right.length ? right : Buffer.alloc(left.length);
  return timingSafeEqual(left, candidate) && left.length === right.length;
}

/** Side-effect-free proof that a presented event key belongs to one binding. */
export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try { body = await request.json(); }
  catch { return NextResponse.json({ ok: false, code: "invalid_json" }, { status: 400 }); }
  const sourceSystem = typeof body.sourceSystem === "string" ? body.sourceSystem.trim().toLowerCase() : "";
  const sourceCompanyId = typeof body.sourceCompanyId === "string" ? body.sourceCompanyId.trim() : "";
  const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
  if (!INTEGRATION_SOURCES.includes(sourceSystem as IntegrationSource) || !sourceCompanyId || !clientId) {
    return NextResponse.json({ ok: false, code: "invalid_request", error: "sourceSystem, sourceCompanyId and clientId are required." }, { status: 400 });
  }
  const db = createAdminClient();
  if (!db) return NextResponse.json({ ok: false, code: "database_unconfigured", error: MISSING_KEY_MESSAGE }, { status: 503 });
  const { data: binding, error } = await db.from("integration_source_bindings")
    .select("gt_client_id, enabled, environment, capabilities, auth_mode, validation_status")
    .eq("source_system", sourceSystem).eq("source_company_id", sourceCompanyId).maybeSingle();
  if (error) return NextResponse.json({ ok: false, code: "binding_read_failed" }, { status: 503 });
  if (!binding) return NextResponse.json({ ok: false, code: "unknown_binding" }, { status: 404 });
  if (binding.gt_client_id !== clientId) return NextResponse.json({ ok: false, code: "tenant_mismatch" }, { status: 403 });
  if (!binding.capabilities?.includes("event_write")) return NextResponse.json({ ok: false, code: "capability_disabled" }, { status: 403 });

  const received = request.headers.get("x-integration-key") ?? "";
  if (!received) return NextResponse.json({ ok: false, code: "unauthorized" }, { status: 401 });
  let credentialValid = false;
  if (binding.auth_mode === "scoped") {
    const { data: credential } = await db.from("integration_credentials").select("credential_id")
      .eq("source_system", sourceSystem).eq("source_company_id", sourceCompanyId).eq("gt_client_id", clientId)
      .eq("capability", "event_write").eq("status", "active")
      .eq("secret_hash", integrationSecretHash(received)).maybeSingle();
    credentialValid = Boolean(credential);
  } else {
    const expected = sourceSystem === "gu" ? process.env.GU_EVENT_INGEST_KEY : process.env.GS_EVENT_INGEST_KEY;
    credentialValid = Boolean(expected && sameSecret(expected, received));
  }
  if (!credentialValid) return NextResponse.json({ ok: false, code: "unauthorized" }, { status: 401 });
  return NextResponse.json({
    ok: true,
    code: "binding_valid",
    binding: {
      sourceSystem, sourceCompanyId, clientId,
      environment: binding.environment,
      enabled: binding.enabled === true,
      validationStatus: binding.validation_status,
      capability: "event_write",
      acceptedContractVersions: ["1.0", "1.1"],
    },
  });
}
