# GU → GT ← GS integration readiness

Status: **verified against an isolated GT database; disabled and not deployed**.

This packet implements the GT/Laptop B portion of `GU_GT_GS_UnifiedMapping.xlsx` without changing existing imports, reports, client handles or production data.

## Tested source baseline

- Repository: GroundTruth / Funnel OS
- Base commit: `2a40f3f2798f89676461be06302d6afaead492ce`
- Integration branch: `codex/gu-gt-gs-integration`
- Runtime inspected: Node.js 24.22.3, Next.js 15, Supabase JS 2.45
- Test backend: isolated Supabase API `127.0.0.1:56321`, database `127.0.0.1:56322`; isolated GT app `127.0.0.1:3002`
- Production: not read, modified, migrated or deployed

## Stable identity crosswalk

GT reporting continues to use the claimed GT handle (`clientId`). A GU UUID or GS tenant ID never replaces it.

| Company | GU `clients.id` | GT claimed handle | GS staging tenant ID | Binding enabled |
|---|---|---|---|---|
| Test Company A | `11111111-1111-4111-8111-111111111111` | `integration_test_a` | `gs-tenant-a` | no (returned to disabled after test) |
| Test Company B | `22222222-2222-4222-8222-222222222222` | `integration_test_b` | `gs-tenant-b` | no (returned to disabled after test) |

The isolated GT database stores transport authorization in `integration_source_bindings`:

- `source_system`: `gu` or `gs`
- `source_company_id`: GU client UUID or GS staging tenant ID
- `gt_client_id`: the existing claimed GT handle
- `enabled`: defaults to `false`

Every source/company pair must be agreed across the three laptops before enabling it.

## Existing GU → GT contracts preserved

- `POST /api/integration/client-handle` reserves the GT handle for a GU `sourceClientId`.
- `POST /api/integration/funnel-schema` replaces the GU-owned journey after ownership verification.
- `POST /api/integration/client-user` grants the GU user access only under the existing account rules.
- `GET /api/integration/actuals` and the existing reporting routes continue to read by GT handle.

## New measured-event contract

`POST /api/integration/events`

The route is unavailable unless all three gates pass:

1. `INTEGRATION_EVENT_INGEST_ENABLED=true`
2. the caller supplies the source-specific `GU_EVENT_INGEST_KEY` or `GS_EVENT_INGEST_KEY` in `x-integration-key`
3. the matching row in `integration_source_bindings` exists, matches the requested GT handle and has `enabled=true`

The broad `INTEGRATION_SHARED_KEY` does not authorize event writes.

### Request

```json
{
  "version": "1.0",
  "sourceSystem": "gu",
  "sourceCompanyId": "GU_CLIENT_UUID",
  "clientId": "claimed_gt_handle",
  "deliveryId": "gu-outbox-attempt-unique-id",
  "event": {
    "originSystem": "gu",
    "originEventId": "gu-form:ORIGINAL_SUBMISSION_ID",
    "kind": "enquiry",
    "name": "Native form submitted",
    "occurredAt": "2026-12-09T02:30:00+08:00",
    "subject": {
      "key": "stable-source-contact-id",
      "email": "person@example.com",
      "phone": "+60123456789"
    },
    "productRef": "optional-source-product-id",
    "stageRef": "lead",
    "roundId": "optional-explicit-GT-round-id",
    "amount": null,
    "currency": null,
    "correctsOriginEventId": null,
    "attributes": {
      "utm_source": "meta"
    }
  }
}
```

Supported event kinds are `enquiry`, `acquisition`, `purchase` and `audit`:

- enquiry/acquisition project to a GT `lead` when a round resolves;
- purchase projects to a GT `sale` and requires non-negative `amount` plus ISO currency;
- audit is retained but never counted as a sale or funnel conversion;
- transport/message delivery is represented by `integration_transport_receipts`, not by a sale.

### Responses

- `202 accepted`: canonical fact and receipt saved. Check `event.counted`; it may be false with `projectionStatus=pending_round`.
- `200 duplicate`: the same logical payload was already accepted; no second GT fact is counted.
- `409 event_conflict`: the same original producer ID was reused with changed content.
- `409 delivery_conflict`: one transport delivery ID was reused with changed content.
- `403 tenant_mismatch`: the source company is bound to a different GT handle.
- `404 unknown_binding`: no agreed crosswalk exists.
- `422 correction_*`: correction target/kind/round is invalid.
- `503 event_ingest_disabled`, `binding_disabled` or key/database unconfigured.

Successful responses return:

```json
{
  "ok": true,
  "code": "accepted",
  "receipt": {
    "id": "RECEIPT_UUID",
    "receivedAt": "UTC_TIMESTAMP",
    "duplicate": false
  },
  "event": {
    "id": "CANONICAL_BUSINESS_EVENT_UUID",
    "originSystem": "gu",
    "originEventId": "gu-form:ORIGINAL_SUBMISSION_ID",
    "projectedEventId": "GT_EVENTS_UUID_OR_NULL",
    "projectionStatus": "counted",
    "counted": true
  }
}
```

## Deduplication and correction semantics

- Logical key: `(GT handle, original producer system, original producer event ID)`.
- A GS relay must preserve GU's `originSystem` and `originEventId`; direct GU and GS-relayed copies then count once.
- Transport identity (`sourceSystem`, source company, delivery ID) is stored separately from the logical fact.
- Exact replay returns the prior fact and never creates a second projected GT event.
- Changed content under the same producer ID is a `409`; the accepted fact is preserved.
- A correction uses a new `originEventId` plus `correctsOriginEventId`.
- A correction preserves the prior canonical payload, marks it superseded and updates the single projected GT fact atomically.
- A correction cannot silently turn a previously counted fact into an unresolved fact.

## Occurrence, receipt and reporting semantics

- `occurredAt` is producer occurrence time.
- `receivedAt` is assigned by GT and never replaces occurrence time.
- A supplied `roundId` must belong to the requested GT client.
- Without `roundId`, GT projects only when the occurrence date resolves to exactly one client round.
- Ambiguous or missing rounds retain the canonical fact with `pending_round`; the response clearly says `counted:false`.
- Existing acquisition/event `roundBasis` remains query behavior and is not rewritten by ingestion.

## Verification still required with the other laptops

1. GU must finish its isolated producer/outbox work and agree the real staging crosswalk with GT and GS.
2. Run one coordinated Company A/B delivery from the actual isolated GU and GS applications, rather than GT's contract harness.
3. Exercise wrong key, producer downtime and recovery across the real three-process path.
4. Record the coordinated evidence against the workbook before any push, migration or release decision.

## Local code and regression results

These checks ran against the isolated worktree and local GT database. They do not substitute for the final coordinated three-laptop test.

| Workbook GT continuity area | Check | Result |
|---|---|---|
| GT-02 rounds | `test:rounds` | 73 passed |
| GT-03 import mapping/preview | `test:import` | 722 passed |
| GT-04 Meta configured actions | `test:meta-dynamic` | passed |
| GT-05 commit/unmatched behavior | covered by `test:import` | passed |
| GT-06 client claim/access | `test:client-integration`, `test:access` | passed; 28 access assertions |
| GT-07 journey schema sync | `test:integration` | passed |
| GT-08 journey overview/filters | `test:import`, `test:period`, `test:rules` | passed |
| GT-09 table/graph round semantics | `test:period`, This Round preview | passed |
| GT-10 custom metric wiring | `test:integration`, `test:meta-dynamic` | passed |
| GT-11 This Round diagnosis | `scripts/this-round-preview.test.mts` | 5 passed |
| GT-12 monthly results | `test:monthly-report` | passed |
| GT-13 finding review | `test:report-workflow` | passed |
| GT-14 PowerPoint export | `test:report-powerpoint` | passed |
| GT-15 ownership/handoff boundary | `test:integration-events` | passed |
| GT-15 database-backed handoff | `test:integration-events-db` | passed: disabled gate, A/B isolation, GU retry, GS relay dedupe, changed-payload conflict, correction lineage, pending round, actuals reconciliation |
| Whole application | `npm run typecheck`, `npm run build` | passed; `/api/integration/events` present in build |

Only `20261209120000_versioned_integration_event_ingestion.sql` was applied to the isolated GT database. The RPC is executable by `service_role` (and its owning `postgres` role), not by `anon` or `authenticated`. Each completed harness run produced exactly one counted lead projection per test company, with retries/relays deduplicated, correction predecessors preserved as `superseded`, unresolved events retained as `pending_round`, and transport receipts retained. All four test bindings were returned to `enabled=false` afterward.

The sandbox restore lacked the normal server-side read grants on existing GT tables. Read-only `service_role` access was restored locally so the existing `/api/integration/actuals` route could be exercised; no production permissions changed. The route was also updated to pass the complete current `fo_cut` signature, avoiding ambiguity while older and newer overloads coexist during a rolling migration.

## Rollback

1. Set `INTEGRATION_EVENT_INGEST_ENABLED=false` and redeploy the isolated app, or set each binding `enabled=false`.
2. Roll back application code if necessary, but **do not drop the three integration tables**. Acknowledged facts and receipts remain auditable.
3. Existing GT imports/reporting continue to use the unchanged `events` and reporting schema.
4. If an integration projection must be corrected, issue a traced correction; do not delete receipts or rewrite producer history.
