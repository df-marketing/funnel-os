import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decideClientUser, magicLinkFields } from "../lib/integration/client-user";
import { decideOwnership, sourceClientIdOf } from "../lib/integration/ownership";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const V7 = "01890f2e-7c5a-7cc1-98c8-a2f4adf5c001";

assert.equal(sourceClientIdOf(undefined), null, "missing sourceClientId is invalid");
assert.equal(sourceClientIdOf("not-a-uuid"), null, "malformed sourceClientId is invalid");
assert.equal(sourceClientIdOf(A.toUpperCase()), A, "sourceClientId is normalised");
assert.equal(sourceClientIdOf(V7), V7, "newer valid UUID versions remain compatible");
assert.equal(decideOwnership({ source_client_id: A }, A), "owned", "the claimed GU client owns the handle");
assert.equal(decideOwnership({ source_client_id: B }, A), "mismatch", "another GU client cannot use the handle");
assert.equal(decideOwnership({ source_client_id: null }, A), "unclaimed", "an unclaimed handle is not silently bound");

assert.deepEqual(decideClientUser({
  userExists: false, isStaff: false, clientIds: [], requestedClientId: "acme",
}), { kind: "allow", alreadyAssigned: false }, "a new email may receive the client");

assert.deepEqual(decideClientUser({
  userExists: true, isStaff: false, clientIds: ["acme"], requestedClientId: "acme",
}), { kind: "allow", alreadyAssigned: true }, "a same-client retry is idempotent");

assert.deepEqual(decideClientUser({
  userExists: true, isStaff: false, clientIds: ["other"], requestedClientId: "acme",
}), { kind: "client-conflict" }, "an email assigned to another client conflicts");

assert.deepEqual(decideClientUser({
  userExists: true, isStaff: true, clientIds: [], requestedClientId: "acme",
}), { kind: "staff-conflict" }, "a staff email is never demoted");

assert.deepEqual(magicLinkFields("https://example.test/link", null), {
  signInLink: "https://example.test/link", linkError: null,
}, "a generated magic link is returned");
assert.deepEqual(magicLinkFields(null, "provider failed"), {
  signInLink: null, linkError: "provider failed",
}, "a provider error is explicit");
assert.deepEqual(magicLinkFields(null, null), {
  signInLink: null, linkError: "Supabase did not return a magic sign-in link",
}, "a missing link never looks successful");

const migration = readFileSync(new URL(
  "../supabase/migrations/20261203090000_claim_client_handle_atomically.sql",
  import.meta.url,
), "utf8");
assert.match(migration, /pg_advisory_xact_lock/, "the claim is serialized in the database transaction");
assert.match(migration, /source_client_id is null/, "only an unowned legacy binding may be adopted");
assert.match(migration, /already_yours/, "an existing valid binding is preserved");

console.log("GU → GT client identity contract: ok");
