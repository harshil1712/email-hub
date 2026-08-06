import { describe, expect, it } from "vitest";

import {
  buildMetadataSearchConditions,
  combineConditions,
  filtersAreConsistent,
} from "./metadata-search";

describe("metadata search condition building", () => {
  it("excludes tombstoned threads by default with no query or filters", () => {
    // An empty query with no filters still excludes tombstoned threads.
    const conditions = buildMetadataSearchConditions({ q: "" });
    expect(conditions).toHaveLength(1);
  });

  it("returns no conditions at all when tombstoned threads are explicitly included", () => {
    expect(buildMetadataSearchConditions({ q: "", includeTombstoned: true })).toEqual([]);
    expect(combineConditions([])).toBeUndefined();
  });

  it("builds a parameterized LIKE condition plus the default tombstone exclusion", () => {
    const conditions = buildMetadataSearchConditions({ q: "refund" });
    // query LIKE + default tombstone exclusion
    expect(conditions).toHaveLength(2);
  });

  it("adds Product/Domain, mailbox, tombstone, and cursor conditions when present", () => {
    const conditions = buildMetadataSearchConditions({
      q: "refund",
      productDomainId: "support",
      mailboxId: "hello",
      includeTombstoned: false,
      cursor: { updatedAtSeconds: 1700000000, threadId: "11111111-1111-4111-8111-111111111111" },
    });
    // q + productDomain + mailbox + status + cursor
    expect(conditions).toHaveLength(5);
  });

  it("omits the tombstone condition when tombstoned threads are included", () => {
    const conditions = buildMetadataSearchConditions({ q: "x", includeTombstoned: true });
    expect(conditions).toHaveLength(1);
  });

  it("combines conditions into a single AND", () => {
    const conditions = buildMetadataSearchConditions({ q: "a", mailboxId: "support" });
    expect(combineConditions(conditions)).toBeDefined();
  });

  it("treats a blank query as no query term but still excludes tombstoned by default", () => {
    expect(buildMetadataSearchConditions({ q: "   " })).toHaveLength(1);
    expect(buildMetadataSearchConditions({ q: "   ", includeTombstoned: true })).toEqual([]);
  });

  it("is consistent only when a mailbox belongs to the requested Product/Domain", () => {
    expect(filtersAreConsistent("support", { productDomainId: "support" })).toBe(true);
    expect(filtersAreConsistent("support", { productDomainId: "hello" })).toBe(false);
    expect(filtersAreConsistent(null, { productDomainId: "hello" })).toBe(true);
    expect(filtersAreConsistent("support", null)).toBe(true);
  });
});