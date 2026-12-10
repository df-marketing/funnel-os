import { NextResponse } from "next/server";
import { getAccess, requireStaff } from "@/lib/auth/access";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";
import {
  approvedEndpoint, decryptIntegrationSecret, encryptIntegrationSecret,
  integrationSecretHash, issueIntegrationSecret, maskedCredential, parseConnectionInput,
} from "@/lib/integration/managed-connections";
import { runReportingSync } from "@/lib/integration/reporting-sync";

export const runtime = "nodejs";

const MAPPING_ENTITY_TYPES = new Set([
  "client", "customer", "product", "stage", "segment", "cohort", "campaign",
  "ad_set", "ad", "asset", "landing_page", "experiment", "event", "transaction",
]);

async function audit(db: NonNullable<ReturnType<typeof createAdminClient>>, args: {
  clientId: string; sourceSystem: string; sourceCompanyId: string; action: string; detail?: Record<string, unknown>;
}) {
  const access = await getAccess();
  await db.from("integration_connection_audit").insert({
    gt_client_id: args.clientId,
    source_system: args.sourceSystem,
    source_company_id: args.sourceCompanyId,
    action: args.action,
    actor_user_id: access.userId,
    detail: args.detail ?? {},
  });
}

async function clientExists(db: NonNullable<ReturnType<typeof createAdminClient>>, clientId: string) {
  const { data, error } = await db.from("client_journey_config").select("client_id").eq("client_id", clientId).limit(1).maybeSingle();
  return !error && Boolean(data);
}

export async function GET(request: Request) {
  const denied = await requireStaff();
  if (denied) return denied;
  const clientId = new URL(request.url).searchParams.get("clientId")?.trim() ?? "";
  if (!clientId) return NextResponse.json({ ok: false, code: "client_required" }, { status: 400 });
  const db = createAdminClient();
  if (!db) return NextResponse.json({ ok: false, code: "database_unconfigured", error: MISSING_KEY_MESSAGE }, { status: 503 });
  if (!await clientExists(db, clientId)) return NextResponse.json({ ok: false, code: "unknown_client" }, { status: 404 });

  const [bindings, credentials, streams, mappings, events, receipts] = await Promise.all([
    db.from("integration_source_bindings").select(
      "source_system, source_company_id, gt_client_id, display_name, environment, endpoint_url, reporting_timezone, currency, capabilities, auth_mode, enabled, validation_status, last_validated_at, validation_error, created_at, updated_at",
    ).eq("gt_client_id", clientId).order("source_system"),
    db.from("integration_credentials").select(
      "credential_id, source_system, source_company_id, capability, key_prefix, status, issued_at, last_used_at, revoked_at",
    ).eq("gt_client_id", clientId).eq("status", "active"),
    db.from("integration_sync_streams").select(
      "stream_id, source_system, source_company_id, stream_key, direction, endpoint_url, enabled, last_attempt_at, last_success_at, last_error, pending_count, failed_count, discrepancy_count, updated_at",
    ).eq("gt_client_id", clientId).order("stream_key"),
    db.from("integration_entity_mappings").select(
      "mapping_id, source_system, source_company_id, entity_type, external_id, gt_reference, mapping_version, active, effective_from, effective_to",
    ).eq("gt_client_id", clientId).eq("active", true).order("entity_type"),
    db.from("integration_business_events").select(
      "business_event_id, origin_system, origin_event_id, event_kind, event_name, occurred_at, received_at, requested_round_id, resolved_round_id, amount, currency, transaction_ref, reverses_transaction_ref, projection_status, projected_event_id",
    ).eq("gt_client_id", clientId).order("received_at", { ascending: false }).limit(50),
    db.from("integration_transport_receipts").select(
      "receipt_id, transport_source, source_company_id, delivery_id, business_event_id, result, detail, received_at",
    ).eq("gt_client_id", clientId).order("received_at", { ascending: false }).limit(50),
  ]);
  const error = bindings.error ?? credentials.error ?? streams.error ?? mappings.error ?? events.error ?? receipts.error;
  if (error) return NextResponse.json({ ok: false, code: "connection_schema_unavailable", error: error.message }, { status: 503 });

  const configuredBase = process.env.GT_PUBLIC_BASE_URL?.trim();
  let baseUrl = new URL(request.url).origin;
  if (configuredBase) {
    try {
      const configured = new URL(configuredBase);
      const local = configured.hostname === "localhost" || configured.hostname === "127.0.0.1";
      if (configured.protocol === "https:" || (process.env.NODE_ENV !== "production" && local)) {
        baseUrl = configured.origin;
      }
    } catch { /* The request origin remains the safe fallback. */ }
  }
  return NextResponse.json({
    ok: true,
    clientId,
    gt: {
      baseUrl,
      eventEndpoint: `${baseUrl}/api/integration/events`,
      contractVersion: "1.1",
    },
    bindings: (bindings.data ?? []).map((binding) => ({
      ...binding,
      credentials: (credentials.data ?? []).filter((item) =>
        item.source_system === binding.source_system && item.source_company_id === binding.source_company_id)
        .map((item) => ({ ...item, masked: maskedCredential(item.key_prefix) })),
      streams: (streams.data ?? []).filter((item) =>
        item.source_system === binding.source_system && item.source_company_id === binding.source_company_id),
      mappings: (mappings.data ?? []).filter((item) =>
        item.source_system === binding.source_system && item.source_company_id === binding.source_company_id),
    })),
    diagnostics: {
      events: events.data ?? [],
      receipts: receipts.data ?? [],
      pending: (events.data ?? []).filter((event) => event.projection_status.startsWith("pending_")).length,
      counted: (events.data ?? []).filter((event) => event.projection_status === "counted").length,
      conflicts: (receipts.data ?? []).filter((receipt) => receipt.result === "conflict").length,
    },
  });
}

export async function POST(request: Request) {
  const denied = await requireStaff();
  if (denied) return denied;
  const db = createAdminClient();
  if (!db) return NextResponse.json({ ok: false, code: "database_unconfigured", error: MISSING_KEY_MESSAGE }, { status: 503 });
  let body: Record<string, unknown>;
  try { body = await request.json(); }
  catch { return NextResponse.json({ ok: false, code: "invalid_json" }, { status: 400 }); }
  const action = typeof body.action === "string" ? body.action : "save";
  const parsed = parseConnectionInput(body);
  if (!parsed.ok) return NextResponse.json({ ok: false, code: "invalid_connection", error: parsed.error }, { status: 400 });
  const value = parsed.value;
  if (!await clientExists(db, value.clientId)) return NextResponse.json({ ok: false, code: "unknown_client" }, { status: 404 });

  const { data: claimed } = await db.from("integration_source_bindings")
    .select("source_company_id, gt_client_id, validation_status, endpoint_url, capabilities")
    .eq("source_system", value.sourceSystem)
    .or(`source_company_id.eq.${value.sourceCompanyId},gt_client_id.eq.${value.clientId}`);
  const conflict = (claimed ?? []).find((row) =>
    row.source_company_id !== value.sourceCompanyId || row.gt_client_id !== value.clientId);
  if (conflict) return NextResponse.json({ ok: false, code: "source_binding_conflict" }, { status: 409 });
  const { data: sibling } = await db.from("integration_source_bindings")
    .select("source_system, reporting_timezone, currency").eq("gt_client_id", value.clientId)
    .neq("source_system", value.sourceSystem).maybeSingle();
  if (sibling?.reporting_timezone && value.reportingTimezone && sibling.reporting_timezone !== value.reportingTimezone) {
    return NextResponse.json({ ok: false, code: "reporting_basis_conflict", error: `This client already reports in ${sibling.reporting_timezone}. GU and GS must use one reporting timezone.` }, { status: 409 });
  }
  if (sibling?.currency && value.currency && sibling.currency !== value.currency) {
    return NextResponse.json({ ok: false, code: "reporting_basis_conflict", error: `This client already reports in ${sibling.currency}. Currency conversion needs an explicit measurement, not a silent binding change.` }, { status: 409 });
  }

  if (action === "save") {
    const { error } = await db.from("integration_source_bindings").upsert({
      source_system: value.sourceSystem,
      source_company_id: value.sourceCompanyId,
      gt_client_id: value.clientId,
      display_name: value.displayName,
      environment: value.environment,
      endpoint_url: value.endpointUrl,
      reporting_timezone: value.reportingTimezone,
      currency: value.currency,
      capabilities: value.capabilities,
      validation_status: "not_validated",
      validation_error: null,
      enabled: false,
      updated_at: new Date().toISOString(),
    }, { onConflict: "source_system,source_company_id" });
    if (error) return NextResponse.json({ ok: false, code: "save_failed", error: error.message }, { status: 500 });
    const desiredStreams = [
      value.capabilities.includes("event_write") ? { stream_key: "measured_events", direction: "inbound" } : null,
      value.capabilities.includes("reporting_read") ? { stream_key: "reporting_intelligence", direction: "read" } : null,
    ].filter((stream): stream is { stream_key: string; direction: string } => Boolean(stream));
    for (const stream of desiredStreams) {
      const { error: streamError } = await db.from("integration_sync_streams").upsert({
      source_system: value.sourceSystem, source_company_id: value.sourceCompanyId,
      gt_client_id: value.clientId, stream_key: stream.stream_key, direction: stream.direction,
      endpoint_url: stream.stream_key === "reporting_intelligence" ? value.endpointUrl : null,
      enabled: false, updated_at: new Date().toISOString(),
      }, { onConflict: "source_system,source_company_id,stream_key" });
      if (streamError) return NextResponse.json({ ok: false, code: "stream_save_failed", error: streamError.message }, { status: 500 });
    }
    const desiredKeys = desiredStreams.map((stream) => stream.stream_key);
    let retiredStreams = db.from("integration_sync_streams").update({ enabled: false, updated_at: new Date().toISOString() })
      .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
    if (desiredKeys.length) retiredStreams = retiredStreams.not("stream_key", "in", `(${desiredKeys.join(",")})`);
    const { error: retireError } = await retiredStreams;
    if (retireError) return NextResponse.json({ ok: false, code: "stream_save_failed", error: retireError.message }, { status: 500 });
    await audit(db, { ...value, action: "connection_saved", detail: { environment: value.environment, capabilities: value.capabilities } });
    return NextResponse.json({ ok: true, code: "saved", enabled: false, validationStatus: "not_validated" });
  }

  if (action === "issue_event_key" || action === "issue_inbound_key") {
    const capability = action === "issue_event_key" ? "event_write" : String(body.capability ?? "");
    if (!["event_write", "schema_read", "actuals_read", "intelligence_read"].includes(capability)) {
      return NextResponse.json({ ok: false, code: "invalid_capability" }, { status: 400 });
    }
    if (!value.capabilities.includes(capability as typeof value.capabilities[number])) {
      return NextResponse.json({ ok: false, code: "capability_disabled" }, { status: 409 });
    }
    const { data: binding } = await db.from("integration_source_bindings").select("source_company_id")
      .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId).maybeSingle();
    if (!binding) return NextResponse.json({ ok: false, code: "save_required", error: "Save the disabled connection before issuing a key." }, { status: 409 });
    const issued = issueIntegrationSecret(value.sourceSystem);
    const { data: current } = await db.from("integration_credentials").select("credential_id")
      .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId)
      .eq("capability", capability).eq("status", "active").maybeSingle();
    const { error } = await db.rpc("rotate_integration_credential", {
      p_source_system: value.sourceSystem, p_source_company_id: value.sourceCompanyId,
      p_gt_client_id: value.clientId, p_capability: capability,
      p_key_prefix: issued.prefix, p_secret_hash: issued.hash, p_encrypted_secret: null,
    });
    if (error) return NextResponse.json({ ok: false, code: "credential_issue_failed", error: error.message }, { status: 500 });
    await db.from("integration_source_bindings").update({
      auth_mode: "scoped", validation_status: "not_validated", enabled: false,
      updated_at: new Date().toISOString(),
    }).eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
    await audit(db, { ...value, action: current ? "inbound_key_rotated" : "inbound_key_issued", detail: { capability } });
    return NextResponse.json({
      ok: true, code: current ? "credential_rotated" : "credential_issued",
      capability,
      secret: issued.secret,
      warning: "Copy this key now. GroundTruth will not display it again.",
    });
  }

  if (action === "save_reporting_key") {
    const secret = typeof body.secret === "string" ? body.secret.trim() : "";
    if (!secret) return NextResponse.json({ ok: false, code: "secret_required" }, { status: 400 });
    const encrypted = encryptIntegrationSecret(secret);
    if (!encrypted) return NextResponse.json({
      ok: false, code: "encryption_unconfigured",
      error: "INTEGRATION_CREDENTIAL_ENCRYPTION_KEY must be a 32-byte base64 or 64-character hex key",
    }, { status: 503 });
    const { error } = await db.rpc("rotate_integration_credential", {
      p_source_system: value.sourceSystem, p_source_company_id: value.sourceCompanyId,
      p_gt_client_id: value.clientId, p_capability: "reporting_read",
      p_key_prefix: `external_${integrationSecretHash(secret).slice(0, 8)}`,
      p_secret_hash: null, p_encrypted_secret: encrypted,
    });
    if (error) return NextResponse.json({ ok: false, code: "credential_save_failed", error: error.message }, { status: 500 });
    await db.from("integration_source_bindings").update({
      validation_status: "not_validated", validation_error: null, enabled: false,
      updated_at: new Date().toISOString(),
    }).eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
    await db.from("integration_sync_streams").update({ enabled: false, updated_at: new Date().toISOString() })
      .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
    await audit(db, { ...value, action: "reporting_key_saved" });
    return NextResponse.json({ ok: true, code: "reporting_key_saved" });
  }

  if (action === "validate") {
    const requested = value.capabilities;
    let validationError: string | null = null;
    const inbound = requested.filter((capability) => capability !== "reporting_read");
    for (const capability of inbound) {
      const { data } = await db.from("integration_credentials").select("credential_id")
        .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId)
        .eq("gt_client_id", value.clientId).eq("capability", capability).eq("status", "active").maybeSingle();
      if (!data) { validationError = `Issue a ${capability} key before validating this capability.`; break; }
    }
    if (!validationError && requested.includes("reporting_read")) {
      if (!value.endpointUrl) validationError = "A reporting-read endpoint is required.";
      const approved = value.endpointUrl ? approvedEndpoint(value.endpointUrl) : null;
      if (approved && !approved.ok) validationError = approved.error;
      if (!validationError && approved?.ok) {
        const { data: credential } = await db.from("integration_credentials").select("encrypted_secret")
          .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId)
          .eq("capability", "reporting_read").eq("status", "active").maybeSingle();
        const secret = credential?.encrypted_secret ? decryptIntegrationSecret(credential.encrypted_secret) : null;
        if (!secret) validationError = "Save a valid encrypted reporting-read key before validation.";
        else {
          try {
            const response = await fetch(approved.url, {
              method: "GET", redirect: "error",
              headers: { "x-integration-key": secret, "accept": "application/json" },
              signal: AbortSignal.timeout(8000), cache: "no-store",
            });
            if (!response.ok) validationError = `Endpoint returned HTTP ${response.status}.`;
            else {
              const contentType = response.headers.get("content-type") ?? "";
              const identity = contentType.includes("application/json")
                ? await response.json() as Record<string, unknown>
                : null;
              const reportedId = identity && [identity.sourceCompanyId, identity.workspaceId, identity.clientId]
                .find((candidate): candidate is string => typeof candidate === "string");
              if (!reportedId) validationError = "Endpoint did not return a verifiable sourceCompanyId, workspaceId or clientId.";
              else if (reportedId !== value.sourceCompanyId) validationError = "Endpoint identity does not match the configured source company/workspace.";
            }
          } catch (error) { validationError = error instanceof Error ? error.message : "Connection check failed."; }
        }
      }
    }
    const status = validationError ? "invalid" : "valid";
    await db.from("integration_source_bindings").update({
      validation_status: status,
      validation_error: validationError,
      last_validated_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
    await audit(db, { ...value, action: validationError ? "connection_validation_failed" : "connection_validated", detail: validationError ? { reason: validationError } : {} });
    return NextResponse.json({ ok: !validationError, code: status, error: validationError }, { status: validationError ? 422 : 200 });
  }

  if (action === "set_enabled") {
    const enabled = body.enabled === true;
    const { data: binding } = await db.from("integration_source_bindings").select("validation_status")
      .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId).maybeSingle();
    if (enabled && binding?.validation_status !== "valid") {
      return NextResponse.json({ ok: false, code: "validation_required" }, { status: 409 });
    }
    if (enabled) {
      const { error: streamError } = await db.from("integration_sync_streams").update({ enabled: true, updated_at: new Date().toISOString() })
        .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
      if (streamError) return NextResponse.json({ ok: false, code: "activation_failed", error: streamError.message }, { status: 500 });
    }
    const { error } = await db.from("integration_source_bindings").update({ enabled, updated_at: new Date().toISOString() })
      .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
    if (error) {
      if (enabled) await db.from("integration_sync_streams").update({ enabled: false, updated_at: new Date().toISOString() })
        .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
      return NextResponse.json({ ok: false, code: "activation_failed", error: error.message }, { status: 500 });
    }
    if (!enabled) await db.from("integration_sync_streams").update({ enabled: false, updated_at: new Date().toISOString() })
      .eq("source_system", value.sourceSystem).eq("source_company_id", value.sourceCompanyId);
    const reconciliation = enabled ? await db.rpc("reconcile_integration_events", {
      p_gt_client_id: value.clientId, p_transport_source: value.sourceSystem,
      p_source_company_id: value.sourceCompanyId, p_limit: 500,
    }) : null;
    await audit(db, { ...value, action: enabled ? "connection_enabled" : "connection_disabled" });
    return NextResponse.json({ ok: true, code: enabled ? "enabled" : "disabled", reconciliation: reconciliation?.data ?? null });
  }

  if (action === "sync_reporting") {
    const result = await runReportingSync({
      db, sourceSystem: value.sourceSystem, sourceCompanyId: value.sourceCompanyId, clientId: value.clientId,
    });
    await audit(db, { ...value, action: result.ok ? "reporting_sync_completed" : "reporting_sync_failed", detail: {
      code: result.code, pages: result.pages, inserted: result.inserted,
      unchanged: result.unchanged, discrepancies: result.discrepancies,
    } });
    return NextResponse.json(result, { status: result.ok ? 200 : result.code === "stream_disabled" ? 409 : 502 });
  }

  if (action === "reconcile_events") {
    const { data, error } = await db.rpc("reconcile_integration_events", {
      p_gt_client_id: value.clientId, p_transport_source: value.sourceSystem,
      p_source_company_id: value.sourceCompanyId, p_limit: 500,
    });
    if (error) return NextResponse.json({ ok: false, code: "reconciliation_failed", error: error.message }, { status: 500 });
    await audit(db, { ...value, action: "events_reconciled", detail: typeof data === "object" && data ? data as Record<string, unknown> : {} });
    return NextResponse.json({ ok: true, code: "reconciled", reconciliation: data });
  }

  if (action === "save_mapping") {
    const entityType = typeof body.entityType === "string" ? body.entityType.trim() : "";
    const externalId = typeof body.externalId === "string" ? body.externalId.trim() : "";
    const gtReference = typeof body.gtReference === "string" ? body.gtReference.trim() : "";
    if (!MAPPING_ENTITY_TYPES.has(entityType) || !externalId || !gtReference) {
      return NextResponse.json({ ok: false, code: "invalid_mapping", error: "Choose an entity type and supply both source and GT references." }, { status: 400 });
    }
    if ((entityType === "stage" || entityType === "product") && !(entityType === "stage" && ["lead", "attendance"].includes(gtReference))) {
      const [scoped, global] = await Promise.all([
        db.from("journey_metrics").select("metric, event_type, product").eq("client_id", value.clientId).eq("metric", gtReference).eq("source", "events").limit(1).maybeSingle(),
        db.from("journey_metrics").select("metric, event_type, product").is("client_id", null).eq("metric", gtReference).eq("source", "events").limit(1).maybeSingle(),
      ]);
      if (scoped.error || global.error) return NextResponse.json({ ok: false, code: "mapping_validation_failed", error: (scoped.error ?? global.error)?.message }, { status: 500 });
      if (!scoped.data && !global.data) return NextResponse.json({
        ok: false, code: "unknown_gt_measurement",
        error: "Stage and product mappings must reference an events-backed journey_metrics.metric configured for this client (or a global metric).",
      }, { status: 422 });
      const metric = scoped.data ?? global.data;
      if (entityType === "product" && (metric?.event_type !== "sale" || !["preview", "middle"].includes(metric?.product ?? ""))) {
        return NextResponse.json({
          ok: false, code: "unsupported_financial_mapping",
          error: "GT financial projections currently require a sale metric whose declared product is preview or middle. Other product meanings remain canonical evidence until a financial metric is configured.",
        }, { status: 422 });
      }
    }
    const metadata = typeof body.metadata === "object" && body.metadata && !Array.isArray(body.metadata) ? body.metadata : {};
    const { data: mapping, error } = await db.rpc("save_integration_entity_mapping", {
      p_gt_client_id: value.clientId, p_source_system: value.sourceSystem,
      p_source_company_id: value.sourceCompanyId, p_entity_type: entityType,
      p_external_id: externalId, p_gt_reference: gtReference, p_metadata: metadata,
    });
    if (error) return NextResponse.json({ ok: false, code: "mapping_save_failed", error: error.message }, { status: 500 });
    const reconciliation = await db.rpc("reconcile_integration_events", {
      p_gt_client_id: value.clientId, p_transport_source: value.sourceSystem,
      p_source_company_id: value.sourceCompanyId, p_limit: 500,
    });
    const mappingVersion = Number((mapping as { mappingVersion?: unknown } | null)?.mappingVersion ?? 0);
    await audit(db, { ...value, action: "mapping_saved", detail: { entityType, externalId, gtReference, version: mappingVersion } });
    return NextResponse.json({ ok: true, code: "mapping_saved", mappingVersion, reconciliation: reconciliation.data ?? null });
  }

  if (action === "retire_mapping") {
    const mappingId = typeof body.mappingId === "string" ? body.mappingId.trim() : "";
    if (!mappingId) return NextResponse.json({ ok: false, code: "mapping_required" }, { status: 400 });
    const { data: mapping } = await db.from("integration_entity_mappings")
      .select("mapping_id, entity_type, external_id").eq("mapping_id", mappingId)
      .eq("gt_client_id", value.clientId).eq("source_system", value.sourceSystem)
      .eq("source_company_id", value.sourceCompanyId).eq("active", true).maybeSingle();
    if (!mapping) return NextResponse.json({ ok: false, code: "mapping_not_found" }, { status: 404 });
    const { error } = await db.from("integration_entity_mappings").update({
      active: false, effective_to: new Date().toISOString(),
    }).eq("mapping_id", mappingId);
    if (error) return NextResponse.json({ ok: false, code: "mapping_retire_failed", error: error.message }, { status: 500 });
    await audit(db, { ...value, action: "mapping_retired", detail: { entityType: mapping.entity_type, externalId: mapping.external_id } });
    return NextResponse.json({ ok: true, code: "mapping_retired" });
  }

  return NextResponse.json({ ok: false, code: "unknown_action" }, { status: 400 });
}
