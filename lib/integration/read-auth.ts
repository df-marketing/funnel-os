import type { SupabaseClient } from "@supabase/supabase-js";
import { checkIntegrationKey } from "@/lib/integration/auth";
import {
  CONNECTION_CAPABILITIES,
  INTEGRATION_SOURCES,
  integrationSecretHash,
  type ConnectionCapability,
  type IntegrationSource,
} from "@/lib/integration/managed-connections";

export type ScopedReadCode =
  | "ok"
  | "unconfigured"
  | "unauthorized"
  | "unknown_binding"
  | "tenant_mismatch"
  | "binding_disabled"
  | "capability_disabled";

export type ScopedReadResult = {
  code: ScopedReadCode;
  mode?: "legacy" | "scoped";
  sourceSystem?: IntegrationSource;
  sourceCompanyId?: string;
};

/**
 * Read routes retain the existing shared/read-only key as a compatibility
 * fallback, while new integrations can use a tenant- and capability-scoped
 * credential. Scoped callers identify their tenant in headers; the requested
 * client remains in the route's normal query/body contract.
 */
export async function authorizeIntegrationRead(args: {
  request: Request;
  db: SupabaseClient;
  clientId: string;
  capability: Extract<ConnectionCapability, "schema_read" | "actuals_read" | "intelligence_read">;
}): Promise<ScopedReadResult> {
  const legacy = checkIntegrationKey(args.request, "read");
  if (legacy === "ok") return { code: "ok", mode: "legacy" };

  const source = args.request.headers.get("x-integration-source")?.trim().toLowerCase() ?? "";
  const sourceCompanyId = args.request.headers.get("x-source-company-id")?.trim() ?? "";
  if (!INTEGRATION_SOURCES.includes(source as IntegrationSource) || !sourceCompanyId) {
    return { code: legacy === "unconfigured" ? "unconfigured" : "unauthorized" };
  }
  if (!CONNECTION_CAPABILITIES.includes(args.capability)) return { code: "capability_disabled" };

  const sourceSystem = source as IntegrationSource;
  const { data: binding, error } = await args.db.from("integration_source_bindings")
    .select("gt_client_id, enabled, capabilities, auth_mode")
    .eq("source_system", sourceSystem)
    .eq("source_company_id", sourceCompanyId)
    .maybeSingle();
  if (error) return { code: "unconfigured", sourceSystem, sourceCompanyId };
  if (!binding) return { code: "unknown_binding", sourceSystem, sourceCompanyId };
  if (binding.gt_client_id !== args.clientId) return { code: "tenant_mismatch", sourceSystem, sourceCompanyId };
  if (binding.enabled !== true) return { code: "binding_disabled", sourceSystem, sourceCompanyId };
  if (!binding.capabilities?.includes(args.capability)) return { code: "capability_disabled", sourceSystem, sourceCompanyId };

  const received = args.request.headers.get("x-integration-key") ?? "";
  if (!received) return { code: "unauthorized", sourceSystem, sourceCompanyId };
  const { data: credential, error: credentialError } = await args.db.from("integration_credentials")
    .select("credential_id")
    .eq("source_system", sourceSystem)
    .eq("source_company_id", sourceCompanyId)
    .eq("gt_client_id", args.clientId)
    .eq("capability", args.capability)
    .eq("status", "active")
    .eq("secret_hash", integrationSecretHash(received))
    .maybeSingle();
  if (credentialError) return { code: "unconfigured", sourceSystem, sourceCompanyId };
  if (!credential) return { code: "unauthorized", sourceSystem, sourceCompanyId };
  await args.db.from("integration_credentials")
    .update({ last_used_at: new Date().toISOString() })
    .eq("credential_id", credential.credential_id);
  return { code: "ok", mode: "scoped", sourceSystem, sourceCompanyId };
}

export function scopedReadStatus(code: ScopedReadCode): number {
  if (code === "unknown_binding") return 404;
  if (code === "tenant_mismatch") return 403;
  if (code === "binding_disabled" || code === "unconfigured") return 503;
  if (code === "capability_disabled") return 403;
  if (code === "unauthorized") return 401;
  return 200;
}
