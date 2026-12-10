import { NextResponse } from "next/server";
import { authorizeEventIngest } from "@/lib/integration/event-auth";
import { validateEventEnvelope } from "@/lib/integration/event-contract";
import { createAdminClient, MISSING_KEY_MESSAGE } from "@/lib/supabase/admin";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 256 * 1024;

type IngestDecision = {
  result?: string;
  receiptId?: string;
  businessEventId?: string;
  projectedEventId?: string | null;
  projectionStatus?: string;
  counted?: boolean;
  receivedAt?: string;
};

function statusFor(result: string | undefined): number {
  if (result === "accepted") return 202;
  if (result === "duplicate") return 200;
  if (result === "event_conflict" || result === "delivery_conflict" || result === "transaction_conflict") return 409;
  if (result === "tenant_mismatch") return 403;
  if (result === "unknown_binding") return 404;
  if (result === "binding_disabled") return 503;
  if (result?.startsWith("correction_")) return 422;
  return 500;
}

/**
 * POST /api/integration/events
 *
 * One versioned logical business fact per request. Transport receipts and the
 * canonical producer fact are persisted atomically by the database function.
 * A 202 may still say counted:false when the event has no unambiguous GT round;
 * acceptance and reporting are deliberately separate states.
 */
export async function POST(request: Request) {
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ ok: false, code: "payload_too_large" }, { status: 413 });
  }

  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json({ ok: false, code: "payload_too_large" }, { status: 413 });
  }

  let input: unknown;
  try { input = JSON.parse(raw); }
  catch {
    return NextResponse.json({ ok: false, code: "invalid_json" }, { status: 400 });
  }

  const parsed = validateEventEnvelope(input);
  if (!parsed.ok) {
    return NextResponse.json({ ok: false, code: "invalid_event", errors: parsed.errors }, { status: 400 });
  }
  const envelope = parsed.value;
  const db = createAdminClient();
  if (!db) return NextResponse.json({ ok: false, code: "database_unconfigured", error: MISSING_KEY_MESSAGE }, { status: 503 });
  const access = await authorizeEventIngest({
    request,
    source: envelope.sourceSystem,
    sourceCompanyId: envelope.sourceCompanyId,
    clientId: envelope.clientId,
    db,
  });
  if (access === "disabled") {
    return NextResponse.json({ ok: false, code: "event_ingest_disabled" }, { status: 503 });
  }
  if (access === "unconfigured") {
    return NextResponse.json({ ok: false, code: "event_ingest_key_unconfigured" }, { status: 503 });
  }
  if (access === "unknown_binding") {
    return NextResponse.json({ ok: false, code: "unknown_binding" }, { status: 404 });
  }
  if (access === "tenant_mismatch") {
    return NextResponse.json({ ok: false, code: "tenant_mismatch" }, { status: 403 });
  }
  if (access === "binding_disabled") {
    return NextResponse.json({ ok: false, code: "binding_disabled" }, { status: 503 });
  }
  if (access !== "ok") {
    return NextResponse.json({ ok: false, code: "unauthorized" }, { status: 401 });
  }

  const event = envelope.event;
  const rpcName = envelope.version === "1.0" ? "ingest_integration_event_v1" : "ingest_integration_event_v2";
  const rpcArgs: Record<string, unknown> = {
    p_transport_source: envelope.sourceSystem,
    p_source_company_id: envelope.sourceCompanyId,
    p_delivery_id: envelope.deliveryId,
    p_gt_client_id: envelope.clientId,
    p_contract_version: envelope.version,
    p_origin_system: event.originSystem,
    p_origin_event_id: event.originEventId,
    p_payload_hash: envelope.payloadHash,
    p_event_kind: event.kind,
    p_event_name: event.name,
    p_occurred_at: event.occurredAt,
    p_subject_key: event.subject.key,
    p_email: event.subject.email,
    p_phone: event.subject.phone,
    p_product_ref: event.productRef,
    p_stage_ref: event.stageRef,
    p_round_id: event.roundId,
    p_amount: event.amount,
    p_currency: event.currency,
    p_corrects_origin_event_id: event.correctsOriginEventId,
    p_payload: { version: envelope.version, clientId: envelope.clientId, event },
  };
  if (envelope.version === "1.1") {
    rpcArgs.p_transaction_ref = event.transactionRef;
    rpcArgs.p_reverses_transaction_ref = event.reversesTransactionRef;
  }
  const { data, error } = await db.rpc(rpcName, rpcArgs);
  if (error) {
    return NextResponse.json({ ok: false, code: "ingest_failed", error: error.message }, { status: 500 });
  }

  const decision = (data ?? {}) as IngestDecision;
  // Health is derived from the canonical facts/receipts after the atomic RPC;
  // it never changes whether a business event is counted.
  const [pending, conflicts] = await Promise.all([
    db.from("integration_business_events").select("business_event_id", { count: "exact", head: true })
      .eq("gt_client_id", envelope.clientId).like("projection_status", "pending_%"),
    db.from("integration_transport_receipts").select("receipt_id", { count: "exact", head: true })
      .eq("gt_client_id", envelope.clientId).eq("result", "conflict"),
  ]);
  if (decision.result === "accepted" || decision.result === "duplicate") await db.from("integration_sync_streams").update({
    checkpoint: {
      receiptId: decision.receiptId ?? null, receivedAt: decision.receivedAt ?? null,
      originSystem: event.originSystem, originEventId: event.originEventId,
    },
    last_success_at: decision.receivedAt ?? new Date().toISOString(), last_error: null,
    pending_count: pending.count ?? 0, discrepancy_count: conflicts.count ?? 0,
    updated_at: new Date().toISOString(),
  }).eq("source_system", envelope.sourceSystem).eq("source_company_id", envelope.sourceCompanyId)
    .eq("stream_key", "measured_events");
  if (decision.result === "accepted" && event.kind === "purchase") await db.rpc("reconcile_integration_events", {
    p_gt_client_id: envelope.clientId, p_transport_source: envelope.sourceSystem,
    p_source_company_id: envelope.sourceCompanyId, p_limit: 100,
  });
  const status = statusFor(decision.result);
  const ok = decision.result === "accepted" || decision.result === "duplicate";
  return NextResponse.json({
    ok,
    code: decision.result ?? "unknown_result",
    receipt: decision.receiptId ? {
      id: decision.receiptId,
      receivedAt: decision.receivedAt ?? null,
      duplicate: decision.result === "duplicate",
    } : null,
    event: decision.businessEventId ? {
      id: decision.businessEventId,
      originSystem: event.originSystem,
      originEventId: event.originEventId,
      projectedEventId: decision.projectedEventId ?? null,
      projectionStatus: decision.projectionStatus ?? null,
      counted: decision.counted === true,
    } : null,
  }, { status });
}
