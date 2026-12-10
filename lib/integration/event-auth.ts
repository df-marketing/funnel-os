import { timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EventIngestSource } from "@/lib/integration/event-contract";
import { integrationSecretHash } from "@/lib/integration/managed-connections";

export type EventIngestAccess = "ok" | "disabled" | "unconfigured" | "unauthorized";

export type ScopedEventIngestAccess = EventIngestAccess | "unknown_binding" | "tenant_mismatch" | "binding_disabled";

function matches(expected: string, received: string): boolean {
  const expectedBytes = Buffer.from(expected);
  const receivedBytes = Buffer.from(received);
  const sameLength = expectedBytes.length === receivedBytes.length;
  const candidate = sameLength ? receivedBytes : Buffer.alloc(expectedBytes.length);
  return timingSafeEqual(expectedBytes, candidate) && sameLength;
}

/** Event writes use source-specific keys; the broad GU integration key is deliberately insufficient. */
export function checkEventIngestAccess(request: Request, source: EventIngestSource): EventIngestAccess {
  if (process.env.INTEGRATION_EVENT_INGEST_ENABLED !== "true") return "disabled";
  const expected = source === "gu"
    ? process.env.GU_EVENT_INGEST_KEY
    : process.env.GS_EVENT_INGEST_KEY;
  if (!expected) return "unconfigured";
  return matches(expected, request.headers.get("x-integration-key") ?? "") ? "ok" : "unauthorized";
}

/**
 * New connections authenticate against a purpose-scoped, revocable credential.
 * Bindings created before managed connections remain on legacy_env so existing
 * GU/GS senders keep working until an operator rotates them deliberately.
 */
export async function authorizeEventIngest(args: {
  request: Request;
  source: EventIngestSource;
  sourceCompanyId: string;
  clientId: string;
  db: SupabaseClient;
}): Promise<ScopedEventIngestAccess> {
  if (process.env.INTEGRATION_EVENT_INGEST_ENABLED !== "true") return "disabled";
  let { data: binding, error } = await args.db.from("integration_source_bindings")
    .select("gt_client_id, enabled, auth_mode")
    .eq("source_system", args.source)
    .eq("source_company_id", args.sourceCompanyId)
    .maybeSingle();
  // A rolling app-first deploy must not interrupt existing legacy senders while
  // the additive managed-connections migration is still being applied.
  if (error && (error as { code?: string }).code === "42703") {
    const legacy = await args.db.from("integration_source_bindings")
      .select("gt_client_id, enabled")
      .eq("source_system", args.source)
      .eq("source_company_id", args.sourceCompanyId)
      .maybeSingle();
    binding = legacy.data ? { ...legacy.data, auth_mode: "legacy_env" } : null;
    error = legacy.error;
  }
  if (error) return "unconfigured";
  if (!binding) return "unknown_binding";
  if (binding.gt_client_id !== args.clientId) return "tenant_mismatch";
  if (binding.enabled !== true) return "binding_disabled";
  if (binding.auth_mode !== "scoped") return checkEventIngestAccess(args.request, args.source);

  const received = args.request.headers.get("x-integration-key") ?? "";
  if (!received) return "unauthorized";
  const hash = integrationSecretHash(received);
  const { data: credential, error: credentialError } = await args.db.from("integration_credentials")
    .select("credential_id")
    .eq("source_system", args.source)
    .eq("source_company_id", args.sourceCompanyId)
    .eq("gt_client_id", args.clientId)
    .eq("capability", "event_write")
    .eq("status", "active")
    .eq("secret_hash", hash)
    .maybeSingle();
  if (credentialError) return "unconfigured";
  if (!credential) return "unauthorized";
  await args.db.from("integration_credentials")
    .update({ last_used_at: new Date().toISOString() })
    .eq("credential_id", credential.credential_id);
  return "ok";
}
