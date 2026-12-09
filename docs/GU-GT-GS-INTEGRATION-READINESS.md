# GU → GT ← GS integration readiness

Status: **code-ready for isolated database verification; disabled and not deployed**.

This packet implements the GT/Laptop B portion of `GU_GT_GS_UnifiedMapping.xlsx` without changing existing imports, reports, client handles or production data.

## Tested source baseline

- Repository: GroundTruth / Funnel OS
- Base commit: `2a40f3f2798f89676461be06302d6afaead492ce`
- Integration branch: `codex/gu-gt-gs-integration`
- Runtime inspected: Node.js 24.22.3, Next.js 15, Supabase JS 2.45
- Test backend: unavailable at implementation time (Docker stopped; local ports 56321 and 3001 closed)
- Production: not read, modified, migrated or deployed

## Stable identity crosswalk

GT reporting continues to use the claimed GT handle (`clientId`). A GU UUID or GS tenant ID never replaces it.

| Company | GU `clients.id` | GT claimed handle | GS staging tenant ID | Binding enabled |
|---|---|---|---|---|
| Test Company A | pending from GU laptop | pending | pending from GS laptop | no |
| Test Company B | pending from GU laptop | pending | pending from GS laptop | no |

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

1. Fill and agree the Company A/B crosswalk above.
2. Start isolated GU and GT backends and use dummy GS staging companies only.
3. Apply only `20261209120000_versioned_integration_event_ingestion.sql` to isolated GT.
4. Add disabled bindings, verify they refuse, then enable only the two dummy bindings.
5. Send one GU enquiry for A and B and verify the canonical row, receipt, projected `events` row and GT reports.
6. Replay exact GU requests; relay the same original event through GS; verify one measured fact.
7. Exercise changed payload, unknown binding, tenant mismatch, malformed request, wrong key, downtime and recovery.
8. Run affected import, round, filter, graph, diagnostic, permission, report review and PPTX regressions.
9. Record workbook tests and evidence before any release decision.

## Local code and regression results

These checks ran against the isolated worktree. They do not substitute for the database-backed Company A/B test above.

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
| Whole application | `npm run typecheck`, `npm run build` | passed; `/api/integration/events` present in build |

Database DDL execution, saved-fact verification and resulting-report reconciliation remain blocked until the isolated GT Supabase stack is available.

## Rollback

1. Set `INTEGRATION_EVENT_INGEST_ENABLED=false` and redeploy the isolated app, or set each binding `enabled=false`.
2. Roll back application code if necessary, but **do not drop the three integration tables**. Acknowledged facts and receipts remain auditable.
3. Existing GT imports/reporting continue to use the unchanged `events` and reporting schema.
4. If an integration projection must be corrected, issue a traced correction; do not delete receipts or rewrite producer history.
