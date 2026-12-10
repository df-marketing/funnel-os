import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readAuth = readFileSync(new URL("../lib/integration/read-auth.ts", import.meta.url), "utf8");
assert.match(readAuth, /binding\.gt_client_id !== args\.clientId/, "scoped reads reject cross-client access");
assert.match(readAuth, /binding\.capabilities\?\.includes\(args\.capability\)/, "scoped reads require the declared capability");
assert.match(readAuth, /\.eq\("secret_hash", integrationSecretHash\(received\)\)/, "presented credentials are compared by stored hash");
assert.match(readAuth, /checkIntegrationKey\(args\.request, "read"\)/, "the existing read-only key remains a compatibility fallback");

const validation = readFileSync(new URL("../app/api/integration/events/validate/route.ts", import.meta.url), "utf8");
assert.match(validation, /code: "binding_valid"/, "event senders receive an explicit binding validation result");
assert.doesNotMatch(validation, /\.insert\(|\.rpc\(/, "credential validation does not create facts or call ingestion procedures");
assert.match(validation, /acceptedContractVersions: \["1\.0", "1\.1"\]/, "validation publishes the supported event contract versions");

const schema = readFileSync(new URL("../app/api/integration/funnel-schema/route.ts", import.meta.url), "utf8");
assert.match(schema, /capability: "schema_read"/, "journey schema reads require schema_read");
const actuals = readFileSync(new URL("../app/api/integration/actuals/route.ts", import.meta.url), "utf8");
assert.match(actuals, /capability: "actuals_read"/, "measured actuals require actuals_read");
const intelligence = readFileSync(new URL("../app/api/integration/intelligence/route.ts", import.meta.url), "utf8");
assert.match(intelligence, /capability: "intelligence_read"/, "versioned evidence requires intelligence_read");

console.log("tenant-scoped integration reads and validation: ok");
