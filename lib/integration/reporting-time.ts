const parts = (instant: string, timeZone: string) => Object.fromEntries(
  new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(instant)).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
);

export function reportingDay(instant: string, timeZone: string): string {
  const value = parts(instant, timeZone);
  return `${value.year}-${value.month}-${value.day}`;
}

export function reportingMonth(instant: string, timeZone: string): string {
  return reportingDay(instant, timeZone).slice(0, 7);
}

/** Broad UTC bounds; callers filter each row by reportingDay afterwards. */
export function broadUtcWindow(from: string, to: string): { from: string; toExclusive: string } {
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);
  start.setUTCDate(start.getUTCDate() - 1);
  end.setUTCDate(end.getUTCDate() + 2);
  return { from: start.toISOString(), toExclusive: end.toISOString() };
}
