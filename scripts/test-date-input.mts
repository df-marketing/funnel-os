import assert from "node:assert/strict";
import {
  changeWindowEnd, changeWindowStart, currentYearDateBounds,
} from "../lib/date-input";

const window = { since: "2026-10-01", until: "2026-10-31" };

assert.deepEqual(
  changeWindowEnd(window, ""),
  { since: "2026-10-01", until: "" },
  "an incomplete Until value must not erase From",
);
assert.deepEqual(
  changeWindowStart(window, ""),
  { since: "", until: "2026-10-31" },
  "an incomplete From value must not erase Until",
);
assert.deepEqual(
  changeWindowEnd(window, "2026-09-30"),
  { since: "2026-09-30", until: "2026-09-30" },
  "a completed earlier Until date still keeps the range valid",
);
assert.deepEqual(
  changeWindowStart(window, "2026-11-01"),
  { since: "2026-11-01", until: "2026-11-01" },
  "a completed later From date still keeps the range valid",
);
assert.deepEqual(currentYearDateBounds(new Date("2026-12-02T00:00:00+08:00")), {
  year: 2026,
  min: "2026-01-01",
  max: "2026-12-31",
});

console.log("date input tests: ok");
