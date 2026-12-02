import assert from "node:assert/strict";
import {
  measuresFrom, toAdRows, withCustomConversionRefs, type MetaActionMeasure,
} from "../lib/meta/insights";

const configured: MetaActionMeasure[] = [
  { metric: "start_application", actionRefs: ["offsite_conversion.custom.123", "Start Application"] },
  { metric: "submit_health", actionRefs: ["Submit Health Info"] },
  { metric: "icare_purchase", actionRefs: ["Purchase"] },
];

assert.deepEqual(measuresFrom([
  { action_type: "offsite_conversion.custom.123", value: "11" },
  { action_type: "offsite_conversion.fb_pixel_submit_health_info", value: "7" },
  { action_type: "omni_purchase", value: "3" },
], configured), {
  start_application: 11,
  submit_health: 7,
  icare_purchase: 3,
});

const numeric = withCustomConversionRefs(configured, [
  { id: "1399337325524932", name: "Start Application" },
  { id: "1379779964286699", name: "Submit Health Info" },
  { id: "1426478446023562", name: "Purchase" },
  { id: "999", name: "Another Client Purchase" },
]);
assert.deepEqual(measuresFrom([
  { action_type: "offsite_conversion.custom.1399337325524932", value: "9" },
  { action_type: "offsite_conversion.custom.1379779964286699", value: "5" },
  { action_type: "offsite_conversion.custom.1426478446023562", value: "2" },
  { action_type: "offsite_conversion.custom.999", value: "100" },
], numeric), {
  start_application: 9,
  submit_health: 5,
  icare_purchase: 2,
}, "custom conversion ids resolve through exact account-level names only");

assert.deepEqual(measuresFrom([
  { action_type: "outbound_click", value: "99" },
], configured), {}, "unconfigured Meta actions must remain absent, not become zero");

const translated = toAdRows([{
  date_start: "2026-10-12",
  campaign_name: "FWD_iCare",
  spend: "0",
  impressions: "0",
  inline_link_clicks: "0",
  actions: [{ action_type: "offsite_conversion.custom.123", value: "2" }],
}], [{ round_id: "fwd-round", start_date: "2026-10-01", end_date: "2026-10-31" }], "link", configured);

assert.equal(translated.rows.length, 1, "a conversion-only row is still a real measurement");
assert.deepEqual(translated.rows[0].measures, { start_application: 2 });
assert.equal(translated.rows[0].spend, 0);
assert.equal(translated.rows[0].clicks, 0);

console.log("meta dynamic action tests: ok");
