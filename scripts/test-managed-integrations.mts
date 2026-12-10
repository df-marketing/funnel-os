import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  approvedEndpoint, decryptIntegrationSecret, encryptIntegrationSecret,
  integrationSecretHash, issueIntegrationSecret, parseConnectionInput,
} from "../lib/integration/managed-connections";

const valid = parseConnectionInput({
  clientId: "client_a",
  sourceSystem: "gs",
  sourceCompanyId: "11111111-1111-4111-8111-111111111111",
  environment: "staging",
  endpointUrl: "https://gs.example.test/reporting",
  reportingTimezone: "Asia/Kuala_Lumpur",
  currency: "myr",
  capabilities: ["event_write", "reporting_read", "intelligence_read", "event_write"],
});
assert.equal(valid.ok, true);
if (!valid.ok) throw new Error("unreachable");
assert.deepEqual(valid.value.capabilities, ["event_write", "reporting_read", "intelligence_read"]);
assert.equal(valid.value.currency, "MYR");

assert.equal(parseConnectionInput({ ...valid.value, endpointUrl: "https://user:secret@gs.example.test/path" }).ok, false, "URLs cannot hide credentials");
assert.equal(parseConnectionInput({ ...valid.value, endpointUrl: "https://gs.example.test/path?token=secret" }).ok, false, "URLs cannot hide secrets in query parameters");
assert.equal(parseConnectionInput({ ...valid.value, clientId: "Other Client" }).ok, false, "GT handles remain stable machine identifiers");

const first = issueIntegrationSecret("gs");
const second = issueIntegrationSecret("gs");
assert.notEqual(first.secret, second.secret, "issued keys are independently revocable secrets");
assert.equal(first.hash, integrationSecretHash(first.secret), "only a deterministic hash is needed for inbound authentication");
assert.equal(first.secret.startsWith(`${first.prefix}_`), true);

const oldKey = process.env.INTEGRATION_CREDENTIAL_ENCRYPTION_KEY;
const oldAllowed = process.env.INTEGRATION_ALLOWED_ORIGINS;
const oldNodeEnv = process.env.NODE_ENV;
try {
  process.env.INTEGRATION_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  const encrypted = encryptIntegrationSecret("outbound-reporting-secret");
  assert.ok(encrypted && !encrypted.includes("outbound-reporting-secret"), "outbound secrets are encrypted at rest");
  assert.equal(decryptIntegrationSecret(encrypted!), "outbound-reporting-secret");

  process.env.NODE_ENV = "production";
  process.env.INTEGRATION_ALLOWED_ORIGINS = "https://gs.example.test";
  assert.equal(approvedEndpoint("https://gs.example.test/reporting").ok, true);
  assert.equal(approvedEndpoint("https://unapproved.example.test/reporting").ok, false, "outbound requests are allowlisted");
  assert.equal(approvedEndpoint("http://gs.example.test/reporting").ok, false, "production connections require TLS");
  assert.equal(approvedEndpoint("http://127.0.0.1:3000/reporting").ok, false, "production cannot be redirected to loopback");
} finally {
  if (oldKey === undefined) delete process.env.INTEGRATION_CREDENTIAL_ENCRYPTION_KEY; else process.env.INTEGRATION_CREDENTIAL_ENCRYPTION_KEY = oldKey;
  if (oldAllowed === undefined) delete process.env.INTEGRATION_ALLOWED_ORIGINS; else process.env.INTEGRATION_ALLOWED_ORIGINS = oldAllowed;
  if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv;
}

const migration = readFileSync(new URL(
  "../supabase/migrations/20261210120000_managed_integration_connections.sql",
  import.meta.url,
), "utf8");
assert.match(migration, /auth_mode text not null default 'legacy_env'/, "existing bindings retain their legacy auth path until deliberately rotated");
assert.match(migration, /enabled boolean not null default false/, "new sync streams cannot start on migration");
assert.match(migration, /revoke all on integration_credentials from public, anon, authenticated/, "credentials are inaccessible to browser roles");
assert.match(migration, /grant select, insert, update on integration_credentials to service_role/, "credential operations remain server-side");
assert.match(migration, /integration_sync_streams/, "durable checkpoint and health state is represented per stream");
assert.match(migration, /integration_entity_mappings/, "tenant-scoped versioned entity mappings are represented explicitly");
assert.match(migration, /intelligence_read/, "versioned intelligence reads have their own least-privilege capability");
assert.match(migration, /create or replace function rotate_integration_credential/, "credential rotation is one database transaction");
assert.match(migration, /revoke all on function rotate_integration_credential[\s\S]*from public, anon, authenticated/, "browser roles cannot rotate credentials");
assert.match(migration, /grant execute on function rotate_integration_credential[\s\S]*to service_role/, "only the server may rotate credentials");
assert.match(migration, /create or replace function save_integration_entity_mapping/, "mapping version replacement is atomic");
assert.match(migration, /revoke all on function save_integration_entity_mapping[\s\S]*from public, anon, authenticated/, "browser roles cannot rewrite mappings");

console.log("managed GU / GS connections: ok");
