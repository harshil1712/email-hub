import { describe, expect, it } from "vitest";

import {
  buildSearchDocument,
  escapeLikeFragment,
  formatSearchCursor,
  isSafeInternalId,
  MAX_INTERNAL_ID_LENGTH,
  MAX_SEARCH_DOC_SUBJECT,
  MAX_SEARCH_DOC_TEXT,
  nextSearchRetryAt,
  parseSearchCursor,
  parseSearchItemName,
  searchDocumentObjectKey,
  searchItemName,
  searchRetryDelaySeconds,
  SEARCH_ITEM_PREFIX,
} from "./search-document";

const TID = "11111111-1111-4111-8111-111111111111";
const MID = "22222222-2222-4222-8222-222222222222";
const LEGACY_TID = "thread_welcome";
const LEGACY_MID = "msg_welcome_1";

describe("search document helpers", () => {
  it("builds a normalized, bounded search document without BCC or HTML", () => {
    const doc = buildSearchDocument({
      threadId: TID,
      mailboxId: "support",
      messageId: MID,
      direction: "inbound",
      subject: "Account question",
      sender: "casey@example.net",
      plainText: "Hello, I need help.",
      occurredAt: 1700000000,
      contentRevision: 3,
    });
    expect(doc.version).toBe(1);
    expect(doc.threadId).toBe(TID);
    expect(doc.mailboxId).toBe("support");
    expect(doc.messageId).toBe(MID);
    expect(doc.subject).toBe("Account question");
    expect(doc.sender).toBe("casey@example.net");
    expect(doc.plainText).toBe("Hello, I need help.");
    expect(doc.occurredAt).toBe(1700000000);
    expect(doc.contentRevision).toBe(3);
    expect(JSON.stringify(doc)).not.toContain("bcc");
    expect(JSON.stringify(doc)).not.toContain("html");
  });

  it("bounds the searchable subject and plain text", () => {
    const doc = buildSearchDocument({
      threadId: TID,
      mailboxId: "support",
      messageId: MID,
      direction: "outbound",
      subject: "s".repeat(1000),
      sender: "maya@northwind.dev",
      plainText: "b".repeat(500_000),
      occurredAt: 0,
      contentRevision: 1,
    });
    expect(doc.subject).toHaveLength(MAX_SEARCH_DOC_SUBJECT);
    expect(doc.plainText).toHaveLength(MAX_SEARCH_DOC_TEXT);
  });

  it("derives a deterministic, bounded R2 search-document object key", () => {
    expect(searchDocumentObjectKey("support", MID)).toBe(`mailboxes/support/search/${MID}.json`);
    expect(searchDocumentObjectKey("support", MID)).toBe(searchDocumentObjectKey("support", MID));
    expect(searchDocumentObjectKey("support", MID)).not.toBe(searchDocumentObjectKey("hello", MID));
  });

  it("builds a parseable app-emitted item name", () => {
    const name = searchItemName(TID, MID);
    expect(name).toBe(`${SEARCH_ITEM_PREFIX}/${TID}/${MID}`);
    expect(parseSearchItemName(name)).toEqual({ threadId: TID, messageId: MID });
  });

  it("parses only app-emitted item names and rejects everything else", () => {
    expect(parseSearchItemName(searchItemName(TID, MID))).toEqual({ threadId: TID, messageId: MID });
    // Legacy preserved seed ids are valid safe internal ids.
    expect(parseSearchItemName(searchItemName(LEGACY_TID, LEGACY_MID))).toEqual({
      threadId: LEGACY_TID,
      messageId: LEGACY_MID,
    });
    // Wrong prefix / foreign item.
    expect(parseSearchItemName(`other/${TID}/${MID}`)).toBeNull();
    // Path traversal / unsafe shapes are rejected.
    expect(parseSearchItemName(`${SEARCH_ITEM_PREFIX}/../${MID}`)).toBeNull();
    expect(parseSearchItemName(`${SEARCH_ITEM_PREFIX}/${TID}/../../etc/passwd`)).toBeNull();
    expect(parseSearchItemName(`${SEARCH_ITEM_PREFIX}/a b/${MID}`)).toBeNull();
    // Malformed arity.
    expect(parseSearchItemName(`${SEARCH_ITEM_PREFIX}/${TID}`)).toBeNull();
    expect(parseSearchItemName(null)).toBeNull();
    expect(parseSearchItemName(undefined)).toBeNull();
  });

  it("applies bounded exponential retry delays that never grow unbounded", () => {
    expect(searchRetryDelaySeconds(1)).toBe(60);
    expect(searchRetryDelaySeconds(2)).toBe(120);
    // Capped: attempts beyond 10 keep doubling from a 2^10 base, hard-capped at 1h.
    const d100 = searchRetryDelaySeconds(100);
    expect(d100).toBeLessThanOrEqual(60 * 60);
    expect(searchRetryDelaySeconds(3)).toBe(searchRetryDelaySeconds(3));
    // Clamps non-positive attempts to a sane minimum.
    expect(searchRetryDelaySeconds(0)).toBe(60);
  });

  it("computes an absolute next_retry_at from the retry delay", () => {
    const now = 1_700_000_000;
    const next = nextSearchRetryAt(2, now);
    expect(next).toBe(now + 120);
  });

  it("escapes LIKE wildcard characters so a literal % or _ is treated literally", () => {
    expect(escapeLikeFragment("50% off")).toBe("50\\% off");
    expect(escapeLikeFragment("a_b")).toBe("a\\_b");
    expect(escapeLikeFragment("plain")).toBe("plain");
    expect(escapeLikeFragment("\\%")).toBe("\\\\\\%");
  });

  it("round-trips a stable search cursor and rejects foreign cursors", () => {
    const cursor = formatSearchCursor(1700000000, TID);
    expect(cursor).toBe(`${SEARCH_ITEM_PREFIX}-cursor:1700000000:${TID}`);
    expect(parseSearchCursor(cursor)).toEqual({ updatedAtSeconds: 1700000000, threadId: TID });
    // Foreign / malformed cursors are ignored.
    expect(parseSearchCursor("other:1700000000:foo")).toBeNull();
    expect(parseSearchCursor(`${SEARCH_ITEM_PREFIX}-cursor:bad:${TID}`)).toBeNull();
    expect(parseSearchCursor(null)).toBeNull();
    expect(parseSearchCursor(undefined)).toBeNull();
  });

  it("round-trips a legacy internal id in a search cursor", () => {
    const cursor = formatSearchCursor(1700000000, LEGACY_TID);
    expect(cursor).toBe(`${SEARCH_ITEM_PREFIX}-cursor:1700000000:${LEGACY_TID}`);
    expect(parseSearchCursor(cursor)).toEqual({ updatedAtSeconds: 1700000000, threadId: LEGACY_TID });
  });

  it("rejects a cursor whose thread id is not a safe internal id", () => {
    expect(parseSearchCursor(`${SEARCH_ITEM_PREFIX}-cursor:1700000000:../..`)).toBeNull();
    expect(parseSearchCursor(`${SEARCH_ITEM_PREFIX}-cursor:1700000000:a b`)).toBeNull();
  });

  it("returns null from formatSearchCursor for invalid ordering keys", () => {
    expect(formatSearchCursor(-1, TID)).toBeNull();
    expect(formatSearchCursor(0, "")).toBeNull();
  });

  it("accepts UUIDs and legacy seed ids as safe internal ids", () => {
    expect(isSafeInternalId(TID)).toBe(true);
    expect(isSafeInternalId(LEGACY_TID)).toBe(true);
    expect(isSafeInternalId(LEGACY_MID)).toBe(true);
    expect(isSafeInternalId("support")).toBe(true);
    expect(isSafeInternalId("a_b-c1")).toBe(true);
  });

  it("rejects unsafe internal ids that could form paths or be misparsed", () => {
    expect(isSafeInternalId("")).toBe(false);
    expect(isSafeInternalId("../etc/passwd")).toBe(false);
    expect(isSafeInternalId("a/b")).toBe(false);
    expect(isSafeInternalId("..")).toBe(false);
    expect(isSafeInternalId("a b")).toBe(false);
    expect(isSafeInternalId("-leading")).toBe(false);
    expect(isSafeInternalId("_leading")).toBe(false);
    expect(isSafeInternalId("a.b")).toBe(false);
    expect(isSafeInternalId("a".repeat(MAX_INTERNAL_ID_LENGTH + 1))).toBe(false);
  });

  it("throws rather than emitting an unsafe R2 key or item name", () => {
    expect(() => searchDocumentObjectKey("../etc", MID)).toThrow(/Unsafe/);
    expect(() => searchDocumentObjectKey("support", "a/b")).toThrow(/Unsafe/);
    expect(() => searchItemName("a/b", MID)).toThrow(/Unsafe/);
    expect(() => searchItemName(TID, "..")).toThrow(/Unsafe/);
    // Safe ids still work.
    expect(searchDocumentObjectKey("support", LEGACY_MID)).toBe(`mailboxes/support/search/${LEGACY_MID}.json`);
    expect(searchItemName(LEGACY_TID, LEGACY_MID)).toBe(`${SEARCH_ITEM_PREFIX}/${LEGACY_TID}/${LEGACY_MID}`);
  });
});