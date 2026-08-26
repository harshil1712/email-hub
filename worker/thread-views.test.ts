import { describe, expect, it } from "vitest";

import {
  isThreadView,
  normalizeThreadView,
  THREAD_VIEWS,
  threadViewCondition,
  type ThreadView,
} from "./thread-views";

function renderSql(condition: unknown): string {
  const c = condition as { queryChunks?: unknown[]; value?: unknown; name?: string };
  const chunks = c.queryChunks ?? (Array.isArray(c.value) ? c.value : [c]);
  return chunks
    .map((ch) => {
      if (typeof ch === "string") return ch;
      const obj = ch as { queryChunks?: unknown[]; value?: unknown; name?: string };
      if (obj.queryChunks) return renderSql(obj);
      if (Array.isArray(obj.value)) return obj.value.join("");
      if (typeof obj.value === "string") return obj.value;
      if (obj.name) return `[${obj.name}]`;
      return "?";
    })
    .join("");
}

describe("thread view predicates", () => {
  it("recognizes the three canonical views and rejects unknown values", () => {
    for (const view of THREAD_VIEWS) expect(isThreadView(view)).toBe(true);
    expect(isThreadView("drafts")).toBe(false);
    expect(isThreadView("")).toBe(false);
    expect(isThreadView("active")).toBe(false);
  });

  it("normalizes unknown or missing views to inbox", () => {
    expect(normalizeThreadView("inbox")).toBe("inbox");
    expect(normalizeThreadView("sent")).toBe("sent");
    expect(normalizeThreadView("resolved")).toBe("resolved");
    expect(normalizeThreadView(undefined)).toBe("inbox");
    expect(normalizeThreadView(null)).toBe("inbox");
    expect(normalizeThreadView("trash")).toBe("inbox");
  });

  it("inbox view filters to active, non-tombstoned threads", () => {
    const condition = threadViewCondition("inbox");
    const sql = renderSql(condition);
    expect(sql).toContain("[status]");
    expect(sql).toContain("active");
    expect(sql).toContain("tombstoned");
  });

  it("resolved view filters to resolved, non-tombstoned threads", () => {
    const condition = threadViewCondition("resolved");
    const sql = renderSql(condition);
    expect(sql).toContain("[status]");
    expect(sql).toContain("resolved");
    expect(sql).toContain("tombstoned");
  });

  it("sent view filters by outbound route existence without waking Agents", () => {
    const condition = threadViewCondition("sent");
    const sql = renderSql(condition);
    expect(sql).toContain("EXISTS");
    expect(sql).toContain("outbound_routes");
    expect(sql).toContain("thread_id");
    expect(sql).toContain("tombstoned");
  });

  it("sent view never references threads.status = 'sent'", () => {
    // The "Sent" lens is not a thread status; it is an activity predicate based
    // on accepted outbound routes.
    const condition = threadViewCondition("sent");
    const sql = renderSql(condition);
    expect(sql).not.toContain("status = 'sent'");
    expect(sql).not.toContain("= sent");
  });
});
