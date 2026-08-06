import { describe, expect, it } from "vitest";

import {
  RECONCILE_PAGE_SIZE,
  nextCursorForPage,
} from "./reconciliation";

describe("bounded scheduled cursor logic", () => {
  it("advances to the last id only when a page is full", () => {
    const page = ["a", "b", "c"];
    expect(nextCursorForPage(page, 3)).toBe("c");
  });

  it("resets to null when a page is not full (end of set, revisit failures)", () => {
    expect(nextCursorForPage(["a", "b"], 3)).toBeNull();
    expect(nextCursorForPage(["a"], 20)).toBeNull();
  });

  it("returns null for an empty page", () => {
    expect(nextCursorForPage([], RECONCILE_PAGE_SIZE)).toBeNull();
  });

  it("never returns a cursor past the observed data", () => {
    // Even when the page is exactly full, the cursor is the last observed id.
    const ids = Array.from({ length: RECONCILE_PAGE_SIZE }, (_, i) => `t${i}`);
    expect(nextCursorForPage(ids, RECONCILE_PAGE_SIZE)).toBe(ids[RECONCILE_PAGE_SIZE - 1]);
  });

  it("continues cleanly across full pages and resets at the tail", () => {
    const ids = Array.from({ length: 55 }, (_, i) => `t${i.toString().padStart(3, "0")}`);
    const pages: string[][] = [];
    let cursor: string | null = null;
    let remaining = [...ids].sort();
    // Simulate DB-side `id > cursor ORDER BY id LIMIT pageSize`.
    do {
      const page = remaining.filter((id) => cursor === null || id > cursor).slice(0, RECONCILE_PAGE_SIZE);
      pages.push(page);
      cursor = nextCursorForPage(page, RECONCILE_PAGE_SIZE);
    } while (cursor !== null);
    expect(pages.flat().sort()).toEqual(ids);
    // 55 = 2 full pages (40) + a tail of 15, which resets the cursor.
    expect(pages.length).toBe(3);
    expect(cursor).toBeNull();
  });
});