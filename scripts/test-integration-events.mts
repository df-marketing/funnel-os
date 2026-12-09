import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkEventIngestAccess } from "../lib/integration/event-auth";
import { validateEventEnvelope } from "../lib/integration/event-contract";

const base = {
  version: "1.0",
  sourceSystem: "gu",
  sourceCompanyId: "11111111-1111-4111-8111-111111111111",
  clientId: "company_a",
  deliveryId: "gu-delivery-001",
  event: {
    originSystem: "gu",
    originEventId: "gu-form:submission-001",
    kind: "enquiry",
    name: "Native form submitted",
    occurredAt: "2026-12-09T02:30:00+08:00",
    subject: { key: "contact-001", email: " Person@Example.com " },
    roundId: "1226-01",
    stageRef: "lead",
    attributes: { utm_source: "meta", answer: "Yes" },
  },
};

const valid = validateEventEnvelope(base);
assert.equal(valid.ok, true, "a valid GU enquiry is accepted by the contract");
if (!valid.ok) throw new Error("unreachable");
assert.equal(valid.value.event.subject.email, "person@example.com", "email is normalized once at the boundary");
assert.equal(valid.value.event.occurredAt, "2026-12-08T18:30:00.000Z", "occurrence time is normalized without becoming receipt time");

const relayed = validateEventEnvelope({
  ...base,
  sourceSystem: "gs",
  sourceCompanyId: "gs-tenant-a",
  deliveryId: "gs-delivery-900",
});
assert.equal(relayed.ok, true, "GS may relay the original GU event identity");
if (!relayed.ok) throw new Error("unreachable");
assert.equal(relayed.value.payloadHash, valid.value.payloadHash, "delivery path is excluded from logical fact identity");

const changed = validateEventEnvelope({
  ...base,
  deliveryId: "gu-delivery-002",
  event: { ...base.event, attributes: { ...base.event.attributes, answer: "No" } },
});
assert.equal(changed.ok, true);
if (!changed.ok) throw new Error("unreachable");
assert.notEqual(changed.value.payloadHash, valid.value.payloadHash, "same producer ID with changed content is detectable");

const spoof = validateEventEnvelope({ ...base, event: { ...base.event, originSystem: "gs" } });
assert.equal(spoof.ok, false, "GU cannot claim a GS-originated event");

const wrongVersion = validateEventEnvelope({ ...base, version: "2" });
assert.equal(wrongVersion.ok, false, "unsupported versions fail before authentication or persistence");

const purchaseWithoutMoney = validateEventEnvelope({
  ...base,
  event: { ...base.event, originEventId: "purchase-1", kind: "purchase" },
});
assert.equal(purchaseWithoutMoney.ok, false, "purchase facts require amount and currency");

const correction = validateEventEnvelope({
  ...base,
  deliveryId: "gu-delivery-003",
  event: {
    ...base.event,
    originEventId: "gu-form:submission-001-correction-1",
    correctsOriginEventId: "gu-form:submission-001",
  },
});
assert.equal(correction.ok, true, "a correction uses a new producer ID and names the fact it supersedes");

const oldEnabled = process.env.INTEGRATION_EVENT_INGEST_ENABLED;
const oldGu = process.env.GU_EVENT_INGEST_KEY;
try {
  process.env.INTEGRATION_EVENT_INGEST_ENABLED = "false";
  assert.equal(checkEventIngestAccess(new Request("https://gt.test"), "gu"), "disabled");
  process.env.INTEGRATION_EVENT_INGEST_ENABLED = "true";
  delete process.env.GU_EVENT_INGEST_KEY;
  assert.equal(checkEventIngestAccess(new Request("https://gt.test"), "gu"), "unconfigured");
  process.env.GU_EVENT_INGEST_KEY = "gu-test-secret";
  assert.equal(checkEventIngestAccess(new Request("https://gt.test", { headers: { "x-integration-key": "wrong" } }), "gu"), "unauthorized");
  assert.equal(checkEventIngestAccess(new Request("https://gt.test", { headers: { "x-integration-key": "gu-test-secret" } }), "gu"), "ok");
} finally {
  if (oldEnabled === undefined) delete process.env.INTEGRATION_EVENT_INGEST_ENABLED;
  else process.env.INTEGRATION_EVENT_INGEST_ENABLED = oldEnabled;
  if (oldGu === undefined) delete process.env.GU_EVENT_INGEST_KEY;
  else process.env.GU_EVENT_INGEST_KEY = oldGu;
}

const migration = readFileSync(new URL(
  "../supabase/migrations/20261209120000_versioned_integration_event_ingestion.sql",
  import.meta.url,
), "utf8");
assert.match(migration, /enabled boolean not null default false/, "bindings are disabled by default");
assert.match(migration, /unique \(gt_client_id, origin_system, origin_event_id\)/, "logical producer identity is unique");
assert.match(migration, /integration_transport_receipts/, "transport receipts are separate from business facts");
assert.match(migration, /event_conflict/, "changed payload with a reused event ID conflicts");
assert.match(migration, /superseded_by_business_event_id/, "corrections retain lineage rather than overwriting evidence");
assert.match(migration, /revoke all on function ingest_integration_event_v1[\s\S]*from public, anon, authenticated/, "the ingestion function is not client executable");
assert.match(migration, /grant execute on function ingest_integration_event_v1[\s\S]*to service_role/, "only the server role receives execution");

console.log("GU / GS -> GT event contract: ok");
