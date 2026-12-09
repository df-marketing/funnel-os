import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

const baseUrl = process.env.GT_TEST_BASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const guKey = process.env.GU_EVENT_INGEST_KEY;
const gsKey = process.env.GS_EVENT_INGEST_KEY;
const sharedKey = process.env.INTEGRATION_SHARED_KEY;
if (!baseUrl || !supabaseUrl || !serviceKey || !guKey || !gsKey || !sharedKey) {
  throw new Error("GT_TEST_BASE_URL, local Supabase values and integration test keys are required");
}

const db = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
const run = `${Date.now()}`;
const guA = "11111111-1111-4111-8111-111111111111";
const guB = "22222222-2222-4222-8222-222222222222";

async function post(payload: Record<string, unknown>, key: string) {
  const response = await fetch(`${baseUrl}/api/integration/events`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-integration-key": key },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

function enquiry(args: { clientId: string; company: string; delivery: string; origin: string; roundId?: string | null }) {
  return {
    version: "1.0",
    sourceSystem: "gu",
    sourceCompanyId: args.company,
    clientId: args.clientId,
    deliveryId: args.delivery,
    event: {
      originSystem: "gu",
      originEventId: args.origin,
      kind: "enquiry",
      name: "Native form submitted",
      occurredAt: "2026-12-09T10:30:00+08:00",
      subject: { key: `contact-${run}`, email: `integration-${run}@example.test` },
      stageRef: "leads",
      roundId: args.roundId ?? null,
      attributes: { source: "contract-test" },
    },
  };
}

async function countProjected(clientId: string) {
  const { data: clientRounds, error: roundsError } = await db.from("rounds").select("round_id").eq("client_id", clientId);
  if (roundsError) throw new Error(`Could not read rounds for ${clientId}: ${JSON.stringify(roundsError)}`);
  const roundIds = (clientRounds ?? []).map((row) => row.round_id);
  if (roundIds.length === 0) return 0;
  const { count, error } = await db.from("events").select("event_id", { count: "exact", head: true })
    .in("round_id", roundIds).eq("event_type", "lead");
  if (error) throw new Error(`Could not count projected events for ${clientId}: ${JSON.stringify(error)}`);
  return count ?? 0;
}

async function main() {
console.log("database-backed smoke: reading GT projection baselines");
const beforeA = await countProjected("integration_test_a");
const beforeB = await countProjected("integration_test_b");

console.log("database-backed smoke: checking disabled bindings");
await db.from("integration_source_bindings").update({ enabled: false }).in("gt_client_id", ["integration_test_a", "integration_test_b"]);
const disabled = await post(enquiry({
  clientId: "integration_test_a", company: guA, delivery: `disabled-${run}`,
  origin: `gu-form:disabled-${run}`, roundId: "INT-A-1226-01",
}), guKey);
assert.equal(disabled.status, 503);
assert.equal(disabled.body.code, "binding_disabled");

const { error: enableError } = await db.from("integration_source_bindings")
  .update({ enabled: true }).in("gt_client_id", ["integration_test_a", "integration_test_b"]);
if (enableError) throw enableError;

const original = enquiry({
  clientId: "integration_test_a", company: guA, delivery: `gu-a-${run}`,
  origin: `gu-form:a-${run}`, roundId: "INT-A-1226-01",
});
const accepted = await post(original, guKey);
assert.equal(accepted.status, 202);
assert.equal(accepted.body.code, "accepted");
assert.equal(accepted.body.event.counted, true);
assert.equal(accepted.body.event.projectionStatus, "counted");
assert.ok(accepted.body.receipt.id);
assert.ok(accepted.body.event.projectedEventId);

const exactRetry = await post(original, guKey);
assert.equal(exactRetry.status, 200);
assert.equal(exactRetry.body.code, "duplicate");
assert.equal(exactRetry.body.event.projectedEventId, accepted.body.event.projectedEventId);

const relay = structuredClone(original) as Record<string, any>;
relay.sourceSystem = "gs";
relay.sourceCompanyId = "gs-tenant-a";
relay.deliveryId = `gs-relay-a-${run}`;
const relayed = await post(relay, gsKey);
assert.equal(relayed.status, 200);
assert.equal(relayed.body.code, "duplicate");
assert.equal(relayed.body.event.projectedEventId, accepted.body.event.projectedEventId);

const changed = structuredClone(original) as Record<string, any>;
changed.deliveryId = `gu-changed-a-${run}`;
changed.event.attributes = { source: "changed-payload" };
const conflict = await post(changed, guKey);
assert.equal(conflict.status, 409);
assert.equal(conflict.body.code, "event_conflict");

const mismatch = await post(enquiry({
  clientId: "integration_test_a", company: guB, delivery: `mismatch-${run}`,
  origin: `gu-form:mismatch-${run}`, roundId: "INT-A-1226-01",
}), guKey);
assert.equal(mismatch.status, 403);
assert.equal(mismatch.body.code, "tenant_mismatch");

const companyB = await post(enquiry({
  clientId: "integration_test_b", company: guB, delivery: `gu-b-${run}`,
  origin: `gu-form:b-${run}`, roundId: "INT-B-1226-01",
}), guKey);
assert.equal(companyB.status, 202);
assert.equal(companyB.body.event.counted, true);

const correction = structuredClone(original) as Record<string, any>;
correction.deliveryId = `gu-correction-a-${run}`;
correction.event.originEventId = `gu-form:a-${run}-correction-1`;
correction.event.correctsOriginEventId = `gu-form:a-${run}`;
correction.event.occurredAt = "2026-12-10T11:30:00+08:00";
const corrected = await post(correction, guKey);
assert.equal(corrected.status, 202);
assert.equal(corrected.body.event.counted, true);
assert.equal(corrected.body.event.projectedEventId, accepted.body.event.projectedEventId);

const pending = enquiry({
  clientId: "integration_test_a", company: guA, delivery: `pending-${run}`,
  origin: `gu-form:pending-${run}`, roundId: null,
}) as Record<string, any>;
pending.event.occurredAt = "2027-02-01T10:00:00+08:00";
pending.event.subject.key = `pending-contact-${run}`;
pending.event.subject.email = `pending-${run}@example.test`;
const pendingResult = await post(pending, guKey);
assert.equal(pendingResult.status, 202);
assert.equal(pendingResult.body.event.counted, false);
assert.equal(pendingResult.body.event.projectionStatus, "pending_round");

assert.equal(await countProjected("integration_test_a"), beforeA + 1, "A has one projected fact after retry, relay, conflict and correction");
assert.equal(await countProjected("integration_test_b"), beforeB + 1, "B is isolated and has one projected fact");

const { data: lineage, error: lineageError } = await db.from("integration_business_events")
  .select("origin_event_id, projection_status, projected_event_id, superseded_by_business_event_id")
  .eq("gt_client_id", "integration_test_a")
  .in("origin_event_id", [`gu-form:a-${run}`, `gu-form:a-${run}-correction-1`]);
if (lineageError) throw lineageError;
assert.equal(lineage?.length, 2);
assert.equal(lineage?.find((row) => row.origin_event_id === `gu-form:a-${run}`)?.projection_status, "superseded");
assert.equal(lineage?.find((row) => row.origin_event_id.endsWith("correction-1"))?.projection_status, "counted");

const actualsResponse = await fetch(`${baseUrl}/api/integration/actuals?clientId=integration_test_a&from=2026-12-01&to=2026-12-31`, {
  headers: { "x-integration-key": sharedKey },
});
assert.equal(actualsResponse.status, 200);
const actuals = await actualsResponse.json() as Record<string, any>;
const leadStage = actuals.stages.find((stage: Record<string, unknown>) => stage.metric === "leads");
assert.equal(leadStage.value, beforeA + 1, "the resulting GT actuals response reads the single projected event");

const { count: receipts, error: receiptError } = await db.from("integration_transport_receipts")
  .select("receipt_id", { count: "exact", head: true })
  .eq("gt_client_id", "integration_test_a").in("delivery_id", [
    `gu-a-${run}`, `gs-relay-a-${run}`, `gu-changed-a-${run}`, `gu-correction-a-${run}`, `pending-${run}`,
  ]);
if (receiptError) throw receiptError;
assert.equal(receipts, 5, "accepted, duplicate, conflict, correction and pending deliveries retain receipts");

const { error: disableAfterError } = await db.from("integration_source_bindings")
  .update({ enabled: false }).in("gt_client_id", ["integration_test_a", "integration_test_b"]);
if (disableAfterError) throw disableAfterError;

console.log("database-backed GU / GS -> GT integration smoke: ok", { run });
}

main().catch((error) => {
  console.error("database-backed GU / GS -> GT integration smoke: failed");
  console.error(error);
  console.error(JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
  process.exitCode = 1;
});
