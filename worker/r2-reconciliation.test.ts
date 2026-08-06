import { describe, expect, it } from "vitest";

import {
  classifyObjectKey,
  isAttachmentKey,
  isOutboundPayloadKey,
  isRawObjectKey,
  isSearchDocumentKey,
  ORPHAN_STATE_MISSING_RAW,
  ORPHAN_STATE_RECOVERABLE,
  PENDING_RECEIPT_STALE_SECONDS,
  RAW_ORPHAN_GRACE_SECONDS,
  rawObjectPrefix,
  rawOrphanDecision,
  stalePendingReceiptStatus,
} from "./r2-reconciliation";

describe("R2 object key classification", () => {
  it("classifies raw inbound MIME keys", () => {
    expect(isRawObjectKey("mailboxes/support/raw/abc123.eml")).toBe(true);
    expect(classifyObjectKey("mailboxes/support/raw/abc123.eml")).toBe("raw");
    expect(isRawObjectKey("mailboxes/support/outbound/abc123.json")).toBe(false);
    expect(rawObjectPrefix("support")).toBe("mailboxes/support/raw/");
  });

  it("classifies outbound payload, attachment, and search keys", () => {
    expect(isOutboundPayloadKey("mailboxes/support/outbound/deadbeef.json")).toBe(true);
    expect(classifyObjectKey("mailboxes/support/outbound/deadbeef.json")).toBe("outbound_payload");
    expect(isAttachmentKey("mailboxes/support/attachments/feed/0")).toBe(true);
    expect(classifyObjectKey("mailboxes/support/attachments/feed/1")).toBe("attachment");
    expect(isSearchDocumentKey("mailboxes/support/search/uuid.json")).toBe(true);
    expect(classifyObjectKey("mailboxes/support/search/uuid.json")).toBe("search");
  });

  it("marks unknown or malformed keys as unknown", () => {
    expect(classifyObjectKey("something/else")).toBe("unknown");
    expect(classifyObjectKey("mailboxes/support/attachments/noslash")).toBe("unknown");
  });
});

describe("raw orphan decision", () => {
  const now = 1_000_000;
  it("never deletes a raw object that has a D1 ownership row", () => {
    expect(
      rawOrphanDecision({ objectKey: "mailboxes/support/raw/a.eml", hasD1Ownership: true, uploadedAt: now - 1000, now }),
    ).toBe("owned");
  });

  it("deletes a raw object with no ownership row only after the grace period", () => {
    const old = now - RAW_ORPHAN_GRACE_SECONDS - 1;
    expect(rawOrphanDecision({ objectKey: "mailboxes/support/raw/a.eml", hasD1Ownership: false, uploadedAt: old, now })).toBe("delete");
  });

  it("keeps a fresh raw object with no ownership row (may be mid-write)", () => {
    const fresh = now - 10;
    expect(rawOrphanDecision({ objectKey: "mailboxes/support/raw/a.eml", hasD1Ownership: false, uploadedAt: fresh, now })).toBe("keep_uncertain");
  });

  it("never deletes non-raw keys via the raw orphan decision", () => {
    // Outbound/attachment/search objects have Agent-local authority, not D1; the
    // raw decision treats them as owned (not candidates for deletion).
    expect(rawOrphanDecision({ objectKey: "mailboxes/support/outbound/x.json", hasD1Ownership: false, uploadedAt: now - 999999, now })).toBe("owned");
  });
});

describe("stale pending receipt status", () => {
  const now = 1_000_000;
  it("treats a recent pending receipt as fresh (not recoverable yet)", () => {
    expect(
      stalePendingReceiptStatus({ rawObjectExists: true, attempts: 0, updatedAt: now - 10, now }),
    ).toBe("fresh");
  });

  it("surfaces a stale pending receipt with a missing raw object as an orphan", () => {
    const old = now - PENDING_RECEIPT_STALE_SECONDS - 1;
    expect(
      stalePendingReceiptStatus({ rawObjectExists: false, attempts: 3, updatedAt: old, now }),
    ).toBe(ORPHAN_STATE_MISSING_RAW);
  });

  it("marks a stale pending receipt with an existing raw object as recoverable", () => {
    const old = now - PENDING_RECEIPT_STALE_SECONDS - 1;
    expect(
      stalePendingReceiptStatus({ rawObjectExists: true, attempts: 3, updatedAt: old, now }),
    ).toBe(ORPHAN_STATE_RECOVERABLE);
  });
});