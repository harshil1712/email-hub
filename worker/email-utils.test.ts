import { describe, expect, it } from "vitest";

import {
  buildDedupeKey,
  cleanPreview,
  dedupeRecipients,
  isAuthorizedThreadSender,
  mailboxIdFromAddress,
  normalizeMailboxAddress,
  normalizeSubject,
  normalizedSenderMatchesThreadParticipant,
  orderedReferenceCandidates,
  r2RawObjectKey,
  resolveOccurredAt,
  routingKey,
  sha256,
  splitReferencesHeader,
  toAttachmentBytes,
} from "./email-utils";

describe("email utilities", () => {
  it("normalizes reply prefixes", () => {
    expect(normalizeSubject("Re: Re: Account question")).toBe("Account question");
    expect(normalizeSubject("Fwd: Launch notes")).toBe("Launch notes");
    expect(normalizeSubject("  ")).toBe("No subject");
  });

  it("creates compact previews", () => {
    expect(cleanPreview("Hello\n\n  this is   a message")).toBe("Hello this is a message");
    expect(cleanPreview("x".repeat(220))).toHaveLength(180);
  });

  it("creates stable SHA-256 hashes", async () => {
    const bytes = new TextEncoder().encode("same message");
    expect(await sha256(bytes)).toBe(await sha256(bytes));
    expect(await sha256(bytes)).toHaveLength(64);
  });

  it("normalizes mailbox addresses for exact comparison", () => {
    expect(normalizeMailboxAddress("  Support@Example.COM ")).toBe("support@example.com");
    expect(normalizeMailboxAddress("support@example.com")).toBe("support@example.com");
  });

  it("authorizes a direct reply sender only when it matches the thread participant", () => {
    expect(isAuthorizedThreadSender("maya@northwind.dev", "MAYA@Northwind.Dev")).toBe(true);
    expect(isAuthorizedThreadSender("maya@northwind.dev", "other@example.com")).toBe(false);
    // A signed route does not authorize a different sender.
    expect(isAuthorizedThreadSender("maya@northwind.dev", "")).toBe(false);
  });

  it("derives a mailbox id from an envelope address", () => {
    expect(mailboxIdFromAddress("Support@Example.COM")).toBe("support");
    expect(mailboxIdFromAddress("hello@example.com")).toBe("hello");
  });

  it("gates an unsigned reference append only on the thread participant matching", () => {
    // An exact normalized match appends to the resolved thread.
    expect(normalizedSenderMatchesThreadParticipant("casey@example.net", "Casey@Example.NET")).toBe(true);
    expect(normalizedSenderMatchesThreadParticipant(" casey@example.net ", "casey@example.net")).toBe(true);
    // A different sender must NOT be appended to the referenced thread.
    expect(normalizedSenderMatchesThreadParticipant("other@example.com", "casey@example.net")).toBe(false);
    // The helper is distinct from isAuthorizedThreadSender (signed-route auth),
    // but both agree on the exact-match rule for the current single participant.
    expect(normalizedSenderMatchesThreadParticipant("", "casey@example.net")).toBe(false);
  });

  it("normalizes routing keys with trimming and lowercasing", () => {
    expect(routingKey("<ABC@EXAMPLE.com>")).toBe("<abc@example.com>");
  });

  it("splits a References header on whitespace", () => {
    expect(splitReferencesHeader("<a@x> <b@x>\n<c@x>")).toEqual(["<a@x>", "<b@x>", "<c@x>"]);
    expect(splitReferencesHeader(undefined)).toEqual([]);
  });

  it("resolves In-Reply-To before References newest-to-oldest", () => {
    const candidates = orderedReferenceCandidates("<in@x>", ["<old@x>", "<mid@x>", "<new@x>"]);
    expect(candidates).toEqual(["<in@x>", "<new@x>", "<mid@x>", "<old@x>"]);
  });

  it("deduplicates values shared between In-Reply-To and References", () => {
    const candidates = orderedReferenceCandidates("<new@x>", ["<old@x>", "<new@x>"]);
    expect(candidates).toEqual(["<new@x>", "<old@x>"]);
  });

  it("returns no candidates when no reference values are present", () => {
    expect(orderedReferenceCandidates(null, [])).toEqual([]);
    expect(orderedReferenceCandidates("  ", [""])).toEqual([]);
  });

  it("prefers Message-ID over raw-hash dedupe keys, scoped to the mailbox", async () => {
    const raw = new TextEncoder().encode("body");
    const withId = await buildDedupeKey("support", "<A@b>", raw);
    expect(withId).toBe("message-id:support:<a@b>");
    const withoutId = await buildDedupeKey("support", null, raw);
    expect(withoutId.startsWith("sha256:support:")).toBe(true);
    // Same raw bytes, different mailbox => different dedupe key.
    expect(withoutId).not.toBe(await buildDedupeKey("hello", null, raw));
  });

  it("derives deterministic, bounded R2 object keys from mailbox and dedupe", async () => {
    const raw = new TextEncoder().encode("body");
    const dedupe = await buildDedupeKey("support", "<A@b>", raw);
    const keyA = await r2RawObjectKey("support", dedupe);
    const keyB = await r2RawObjectKey("support", dedupe);
    expect(keyA).toBe(keyB);
    expect(keyA.startsWith("mailboxes/support/raw/")).toBe(true);
    expect(keyA.endsWith(".eml")).toBe(true);
    expect(keyA).not.toBe(await r2RawObjectKey("hello", dedupe));
  });

  it("deduplicates recipients by (type, normalizedAddress) keeping first occurrence", () => {
    const deduped = dedupeRecipients([
      { type: "to", normalizedAddress: "a@x.com", displayName: "A" },
      { type: "to", normalizedAddress: "a@x.com", displayName: "A2" },
      { type: "cc", normalizedAddress: "b@x.com", displayName: null },
      { type: "to", normalizedAddress: "b@x.com", displayName: null },
    ]);
    expect(deduped).toEqual([
      { type: "to", normalizedAddress: "a@x.com", displayName: "A" },
      { type: "cc", normalizedAddress: "b@x.com", displayName: null },
      { type: "to", normalizedAddress: "b@x.com", displayName: null },
    ]);
  });

  it("converts only binary attachment bodies to storable bytes", () => {
    expect(toAttachmentBytes(new Uint8Array([1, 2, 3]))).toEqual(new Uint8Array([1, 2, 3]));
    expect(toAttachmentBytes(new ArrayBuffer(4))).toBeInstanceOf(Uint8Array);
    expect(toAttachmentBytes("inline text")).toBeNull();
  });

  it("uses a sane parsed Date header for occurredAt and falls back otherwise", () => {
    const fallback = new Date("2026-08-06T12:00:00Z");
    expect(resolveOccurredAt("Thu, 06 Aug 2026 10:00:00 +0000", fallback)).toBe(
      new Date("2026-08-06T10:00:00Z").getTime() / 1000,
    );
    // Absurd future date is rejected in favor of receipt time.
    expect(resolveOccurredAt("Fri, 06 Aug 2030 10:00:00 +0000", fallback)).toBe(
      Math.floor(fallback.getTime() / 1000),
    );
    // Missing/invalid header falls back to receipt time.
    expect(resolveOccurredAt(undefined, fallback)).toBe(Math.floor(fallback.getTime() / 1000));
    expect(resolveOccurredAt("not a date", fallback)).toBe(Math.floor(fallback.getTime() / 1000));
  });
});
