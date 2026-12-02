export type DateWindow = { since: string; until: string };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export const isCompleteDate = (value: string): boolean => ISO_DAY.test(value);

/**
 * Keep a valid range without letting a browser's temporary empty value erase
 * the other end while somebody is still typing.
 */
export function changeWindowStart(window: DateWindow, since: string): DateWindow {
  return {
    since,
    until: isCompleteDate(since) && isCompleteDate(window.until) && since > window.until
      ? since
      : window.until,
  };
}

export function changeWindowEnd(window: DateWindow, until: string): DateWindow {
  return {
    until,
    since: isCompleteDate(until) && isCompleteDate(window.since) && until < window.since
      ? until
      : window.since,
  };
}

/** Native date pickers stay in the operator's current local year. */
export function currentYearDateBounds(now = new Date()) {
  const year = now.getFullYear();
  return { year, min: `${year}-01-01`, max: `${year}-12-31` };
}
