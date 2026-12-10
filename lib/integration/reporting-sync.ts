import type { SupabaseClient } from "@supabase/supabase-js";
import { approvedEndpoint, decryptIntegrationSecret } from "@/lib/integration/managed-connections";
import { validateReportingFeed, type ReportingRecord } from "@/lib/integration/reporting-contract";

const PAGE_LIMIT = 500;
const MAX_PAGES_PER_RUN = 10;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

export type ReportingSyncResult = {
  ok: boolean;
  code: string;
  pages: number;
  inserted: number;
  unchanged: number;
  discrepancies: number;
  nextCursor: string | null;
  hasMore: boolean;
  error?: string;
};

const fail = async (db: SupabaseClient, streamId: string | null, result: ReportingSyncResult, leaseToken?: string | null) => {
  if (streamId) {
    const { data } = await db.from("integration_sync_streams").select("failed_count").eq("stream_id", streamId).maybeSingle();
    let update = db.from("integration_sync_streams").update({
      last_error: result.error ?? result.code,
      failed_count: Number(data?.failed_count ?? 0) + 1,
      last_attempt_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      lease_token: null, lease_until: null,
    }).eq("stream_id", streamId);
    if (leaseToken) update = update.eq("lease_token", leaseToken);
    await update;
  }
  return result;
};

export async function runReportingSync(args: {
  db: SupabaseClient;
  sourceSystem: "gu" | "gs";
  sourceCompanyId: string;
  clientId: string;
  leaseToken?: string | null;
}): Promise<ReportingSyncResult> {
  const { db, sourceSystem, sourceCompanyId, clientId, leaseToken = null } = args;
  let ownedLeaseToken = leaseToken;
  const empty = { pages: 0, inserted: 0, unchanged: 0, discrepancies: 0, nextCursor: null, hasMore: false };
  const [bindingResult, credentialResult, streamResult] = await Promise.all([
    db.from("integration_source_bindings").select("enabled, endpoint_url, capabilities")
      .eq("source_system", sourceSystem).eq("source_company_id", sourceCompanyId).eq("gt_client_id", clientId).maybeSingle(),
    db.from("integration_credentials").select("credential_id, encrypted_secret")
      .eq("source_system", sourceSystem).eq("source_company_id", sourceCompanyId).eq("gt_client_id", clientId)
      .eq("capability", "reporting_read").eq("status", "active").maybeSingle(),
    db.from("integration_sync_streams").select("stream_id, enabled, checkpoint, failed_count, discrepancy_count, lease_token, lease_until")
      .eq("source_system", sourceSystem).eq("source_company_id", sourceCompanyId).eq("gt_client_id", clientId)
      .eq("stream_key", "reporting_intelligence").maybeSingle(),
  ]);
  const streamId = streamResult.data?.stream_id ?? null;
  const firstError = bindingResult.error ?? credentialResult.error ?? streamResult.error;
  if (firstError) return fail(db, streamId, { ok: false, code: "configuration_read_failed", ...empty, error: firstError.message }, leaseToken);
  const binding = bindingResult.data;
  const stream = streamResult.data;
  if (!binding || !stream) return fail(db, streamId, { ok: false, code: "stream_unconfigured", ...empty, error: "Save the connection and reporting stream first." }, leaseToken);
  const leaseActive = stream.lease_until && Date.parse(stream.lease_until) > Date.now();
  if (ownedLeaseToken && stream.lease_token !== ownedLeaseToken) return { ok: false, code: "lease_lost", ...empty, error: "The reporting stream lease is no longer owned by this worker." };
  if (!ownedLeaseToken && leaseActive) return { ok: false, code: "stream_busy", ...empty, error: "A reporting sync is already running." };
  if (!binding.enabled || !stream.enabled) return ownedLeaseToken
    ? fail(db, streamId, { ok: false, code: "stream_disabled", ...empty, error: "The validated connection and stream must both be enabled." }, ownedLeaseToken)
    : { ok: false, code: "stream_disabled", ...empty, error: "The validated connection and stream must both be enabled." };
  if (!binding.capabilities?.includes("reporting_read")) return fail(db, streamId, { ok: false, code: "capability_disabled", ...empty, error: "reporting_read is not enabled for this binding." }, ownedLeaseToken);
  if (!binding.endpoint_url) return fail(db, streamId, { ok: false, code: "endpoint_missing", ...empty, error: "The reporting endpoint is missing." }, ownedLeaseToken);
  const endpoint = approvedEndpoint(binding.endpoint_url);
  if (!endpoint.ok) return fail(db, streamId, { ok: false, code: "endpoint_rejected", ...empty, error: endpoint.error }, ownedLeaseToken);
  const secret = credentialResult.data?.encrypted_secret ? decryptIntegrationSecret(credentialResult.data.encrypted_secret) : null;
  if (!secret) return fail(db, streamId, { ok: false, code: "credential_unavailable", ...empty, error: "The reporting-read credential is missing or cannot be decrypted." }, ownedLeaseToken);

  if (!ownedLeaseToken) {
    const { data: claimedLease, error: claimError } = await db.rpc("claim_integration_reporting_stream", { p_stream_id: stream.stream_id });
    if (claimError) return fail(db, streamId, { ok: false, code: "claim_failed", ...empty, error: claimError.message });
    if (!claimedLease) return { ok: false, code: "stream_busy", ...empty, error: "A reporting sync is already running." };
    ownedLeaseToken = claimedLease as string;
  }

  const checkpoint = stream.checkpoint && typeof stream.checkpoint === "object" && !Array.isArray(stream.checkpoint)
    ? stream.checkpoint as Record<string, unknown> : {};
  let cursor = typeof checkpoint.cursor === "string" ? checkpoint.cursor : null;
  let inserted = 0, unchanged = 0, discrepancies = 0, pages = 0, hasMore = false;
  let lastGeneratedAt: string | null = null;
  await db.from("integration_sync_streams").update({ last_attempt_at: new Date().toISOString(), last_error: null }).eq("stream_id", stream.stream_id);

  try {
    do {
      const url = new URL(endpoint.url);
      url.searchParams.set("limit", String(PAGE_LIMIT));
      if (cursor) url.searchParams.set("cursor", cursor);
      const response = await fetch(url, {
        method: "GET", redirect: "error", cache: "no-store",
        headers: { "x-integration-key": secret, accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Reporting endpoint returned HTTP ${response.status}.`);
      const declaredBytes = Number(response.headers.get("content-length") ?? 0);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_PAGE_BYTES) throw new Error("Reporting page exceeds the 2 MB limit.");
      const raw = await response.text();
      if (Buffer.byteLength(raw, "utf8") > MAX_PAGE_BYTES) throw new Error("Reporting page exceeds the 2 MB limit.");
      let json: unknown;
      try { json = JSON.parse(raw); }
      catch { throw new Error("Reporting endpoint returned invalid JSON."); }
      const parsed = validateReportingFeed(json);
      if (!parsed.ok) throw new Error(`Invalid reporting feed: ${parsed.errors.slice(0, 5).map((error) => `${error.field} ${error.message}`).join("; ")}`);
      const feed = parsed.value;
      if (feed.sourceSystem !== sourceSystem || feed.sourceCompanyId !== sourceCompanyId) {
        throw new Error("Reporting feed identity does not match the configured source binding.");
      }
      if (feed.cursor !== cursor) throw new Error("Reporting feed cursor does not match the requested checkpoint.");
      pages += 1;
      lastGeneratedAt = feed.generatedAt;

      const existingByKey = new Map<string, { payload_hash: string }>();
      const externalIds = [...new Set(feed.records.map((record) => record.externalId))];
      if (externalIds.length) {
        const { data, error } = await db.from("integration_reporting_records")
          .select("external_id, source_version, payload_hash")
          .eq("gt_client_id", clientId).eq("source_system", sourceSystem)
          .eq("source_company_id", sourceCompanyId).in("external_id", externalIds);
        if (error) throw new Error(`Could not reconcile reporting records: ${error.message}`);
        for (const row of data ?? []) existingByKey.set(`${row.external_id}\u0000${row.source_version}`, { payload_hash: row.payload_hash });
      }

      const fresh: ReportingRecord[] = [];
      for (const record of feed.records) {
        const existing = existingByKey.get(`${record.externalId}\u0000${record.version}`);
        if (!existing) fresh.push(record);
        else if (existing.payload_hash === record.payloadHash) unchanged += 1;
        else discrepancies += 1;
      }
      if (fresh.length) {
        const { error } = await db.from("integration_reporting_records").insert(fresh.map((record) => ({
          gt_client_id: clientId, source_system: sourceSystem, source_company_id: sourceCompanyId,
          record_type: record.type, external_id: record.externalId, source_version: record.version,
          observed_at: record.observedAt, effective_from: record.effectiveFrom, effective_to: record.effectiveTo,
          subject_ref: record.subjectRef, product_ref: record.productRef, segment_ref: record.segmentRef,
          campaign_ref: record.campaignRef, experiment_ref: record.experimentRef, transaction_ref: record.transactionRef,
          metric_ref: record.metricRef, status: record.status, value: record.value,
          numerator: record.numerator, denominator: record.denominator, unit: record.unit,
          currency: record.currency, basis: record.basis, attributes: record.attributes,
          withdrawn: record.withdrawn, backfill: record.backfill,
          corrects_external_id: record.correctsExternalId,
          corrects_source_version: record.correctsVersion,
          payload_hash: record.payloadHash,
        })));
        if (error) throw new Error(`Could not persist reporting records: ${error.message}`);
        inserted += fresh.length;
      }
      hasMore = feed.hasMore;
      if (hasMore && (!feed.nextCursor || feed.nextCursor === cursor)) throw new Error("Reporting feed did not advance its cursor.");
      cursor = feed.nextCursor;
    } while (hasMore && pages < MAX_PAGES_PER_RUN);

    const now = new Date().toISOString();
    const pending = hasMore ? 1 : 0;
    let successUpdate = db.from("integration_sync_streams").update({
      checkpoint: { cursor, generatedAt: lastGeneratedAt, syncedAt: now },
      last_success_at: now, last_error: null, pending_count: pending, failed_count: 0,
      discrepancy_count: Number(stream.discrepancy_count ?? 0) + discrepancies,
      lease_token: null, lease_until: null,
      updated_at: now,
    }).eq("stream_id", stream.stream_id);
    if (ownedLeaseToken) successUpdate = successUpdate.eq("lease_token", ownedLeaseToken);
    await successUpdate;
    if (credentialResult.data?.credential_id) await db.from("integration_credentials")
      .update({ last_used_at: now }).eq("credential_id", credentialResult.data.credential_id);
    return { ok: true, code: hasMore ? "partial" : "synced", pages, inserted, unchanged, discrepancies, nextCursor: cursor, hasMore };
  } catch (error) {
    return fail(db, stream.stream_id, {
      ok: false, code: "sync_failed", pages, inserted, unchanged, discrepancies,
      nextCursor: cursor, hasMore, error: error instanceof Error ? error.message : "Reporting sync failed.",
    }, ownedLeaseToken);
  }
}
