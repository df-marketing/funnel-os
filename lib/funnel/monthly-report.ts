import type { Cut } from "./data";
import { movesFor, type Move } from "./analysis";

/** Reach and Frequency are valid only at the exact Meta query scope. They are
 * intentionally excluded from report findings until the reporting layer can
 * provide a deduplicated month-level value. */
export const NON_PUBLISHABLE_MONTH_KEYS = new Set(["reach", "freq"]);

export function monthWindow(key: string | null | undefined): string | null {
  const match = /^(\d{4})-(\d{2})$/.exec(key ?? "");
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]);
  if (!Number.isInteger(year) || month < 1 || month > 12) return null;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${match[1]}-${match[2]}-01..${match[1]}-${match[2]}-${String(last).padStart(2, "0")}`;
}

export type MonthlyReportSelection = {
  selected: Cut | null;
  previous: Cut | null;
  moves: Move[];
  significant: Move[];
};

export function selectMonthlyReport(
  cuts: readonly Cut[],
  requestedKey: string | null | undefined,
  baseline: Cut | null,
): MonthlyReportSelection {
  const selectedIndex = requestedKey
    ? cuts.findIndex((cut) => cut.cut_key === requestedKey)
    : cuts.length - 1;
  const resolvedIndex = selectedIndex >= 0 ? selectedIndex : cuts.length - 1;
  const selected = resolvedIndex >= 0 ? cuts[resolvedIndex] : null;
  const previous = resolvedIndex > 0 ? cuts[resolvedIndex - 1] : null;
  const moves = movesFor(selected?.m ?? null, previous?.m ?? null, baseline?.m ?? null);
  const significant = moves.filter((move) =>
    !NON_PUBLISHABLE_MONTH_KEYS.has(move.key)
    && move.direction !== "neutral"
    && !move.thin
    && move.deltaPct !== null
    && Math.abs(move.deltaPct) >= 10,
  );
  return { selected, previous, moves, significant };
}
