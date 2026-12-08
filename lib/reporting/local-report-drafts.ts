import type { DraftInput } from "./report-drafts";

export type BrowserReportDraft = DraftInput & { savedAt: string; source: "browser" };

const PREFIX = "gt-report-draft:";

export function browserDraftKey(input: Pick<DraftInput, "clientId" | "reportMonth" | "metricKey" | "filterSignature">) {
  return `${PREFIX}${input.clientId}:${input.reportMonth}:${input.metricKey}:${encodeURIComponent(input.filterSignature)}`;
}

export function saveBrowserDraft(input: DraftInput) {
  if (typeof window === "undefined") return;
  const value: BrowserReportDraft = { ...input, savedAt: new Date().toISOString(), source: "browser" };
  window.localStorage.setItem(browserDraftKey(input), JSON.stringify(value));
}

export function loadBrowserDrafts(clientId: string, reportMonth: string): BrowserReportDraft[] {
  if (typeof window === "undefined") return [];
  const prefix = `${PREFIX}${clientId}:${reportMonth}:`;
  const drafts: BrowserReportDraft[] = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (!key?.startsWith(prefix)) continue;
    try {
      const value = JSON.parse(window.localStorage.getItem(key) ?? "null") as BrowserReportDraft | null;
      if (value?.clientId === clientId && value.reportMonth === reportMonth && Array.isArray(value.findings)) drafts.push(value);
    } catch {
      // One malformed browser draft must not hide the rest.
    }
  }
  return drafts.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}
