import { describe, expect, it } from "vitest";

import {
  approvalIsExpired,
  buildReplyPayload,
  canSubmitInitialMessage,
  canResubmitUncertain,
  canTransitionIntent,
  decideConfirmSend,
  isSendContextCurrent,
  outboundSubject,
  payloadObjectKey,
  SEND_APPROVAL_TTL_SECONDS,
  SEND_INTENT_STATES,
  serializePayload,
  serializePayloadTextOnly,
} from "./send-intent";
import { sha256 } from "./email-utils";

describe("outbound subject", () => {
  it("keeps a new-message subject direct and prefixes replies", () => {
    expect(outboundSubject("Account question", true)).toBe("Account question");
    expect(outboundSubject("Account question", false)).toBe("Re: Account question");
    expect(outboundSubject("   ", true)).toBe("No subject");
  });

  it("allows initial sends only for empty threads or idempotent replays", () => {
    expect(canSubmitInitialMessage(0, false)).toBe(true);
    expect(canSubmitInitialMessage(1, false)).toBe(false);
    expect(canSubmitInitialMessage(1, true)).toBe(true);
  });
});

describe("send-intent state transitions", () => {
  it("allows approved -> submitting -> accepted", () => {
    expect(canTransitionIntent("approved", "submitting")).toBe(true);
    expect(canTransitionIntent("submitting", "accepted")).toBe(true);
  });

  it("allows submitting to fail or become uncertain", () => {
    expect(canTransitionIntent("submitting", "failed")).toBe(true);
    expect(canTransitionIntent("submitting", "uncertain")).toBe(true);
  });

  it("never auto-resends an uncertain intent", () => {
    // There is intentionally NO uncertain -> submitting transition: the provider
    // may already have accepted the send and duplicate-safe idempotency is not
    // established, so an uncertain intent is never automatically resent.
    expect(canTransitionIntent("uncertain", "submitting")).toBe(false);
    // uncertain -> accepted is an explicit operator repair (reconcile-forward)
    // that does NOT send: it records a known provider message id after a
    // post-accept local commit failure. It is never invoked by cron.
    expect(canTransitionIntent("uncertain", "accepted")).toBe(true);
    expect(canTransitionIntent("uncertain", "uncertain")).toBe(false);
  });

  it("only allows operator re-approval from uncertain and failed", () => {
    expect(canTransitionIntent("uncertain", "approved")).toBe(true);
    expect(canTransitionIntent("failed", "approved")).toBe(true);
  });

  it("allows cancelling approved (unsent) and uncertain (abandon) intents", () => {
    expect(canTransitionIntent("approved", "cancelled")).toBe(true);
    // An operator may abandon an uncertain intent (never send, no message).
    expect(canTransitionIntent("uncertain", "cancelled")).toBe(true);
    expect(canTransitionIntent("submitting", "cancelled")).toBe(false);
    expect(canTransitionIntent("accepted", "cancelled")).toBe(false);
  });

  it("never transitions accepted or cancelled", () => {
    expect(canTransitionIntent("accepted", "submitting")).toBe(false);
    expect(canTransitionIntent("cancelled", "approved")).toBe(false);
  });

  it("every declared state is reachable in the transition graph from approved", () => {
    // Every state except `approved` itself must be reachable via legal edges so
    // the declared state set and the transition map do not drift apart.
    const reachable = new Set<string>(["approved"]);
    const queue = ["approved"];
    while (queue.length) {
      const from = queue.shift()!;
      for (const to of SEND_INTENT_STATES) {
        if (canTransitionIntent(from as never, to as never) && !reachable.has(to)) {
          reachable.add(to);
          queue.push(to);
        }
      }
    }
    for (const state of SEND_INTENT_STATES) {
      expect(reachable.has(state)).toBe(true);
    }
  });
});

describe("send-intent immutable payload", () => {
  it("builds a fixed-order payload for a reply", () => {
    const payload = buildReplyPayload({
      from: { email: "support@example.com", name: "Atlas Support" },
      to: "maya@example.net",
      replyTo: "support@example.com",
      subject: "Re: Account question",
      text: "Sure, happy to help.",
      inReplyTo: "<welcome-1@example.com>",
    });
    expect(Object.keys(payload)).toEqual(["from", "to", "replyTo", "subject", "text", "inReplyTo", "html", "attachments"]);
    expect(payload.attachments).toEqual([]);
    expect(payload.html).toBeNull();
    expect(payload.from).toEqual({ email: "support@example.com", name: "Atlas Support" });
  });

  it("serializes identical inputs identically (stable hash basis)", () => {
    const a = serializePayload(
      buildReplyPayload({
        from: { email: "a@x", name: "A" },
        to: "b@x",
        replyTo: "a@x",
        subject: "S",
        text: "Hello",
        inReplyTo: "<i@x>",
      }),
    );
    const b = serializePayload(
      buildReplyPayload({
        from: { email: "a@x", name: "A" },
        to: "b@x",
        replyTo: "a@x",
        subject: "S",
        text: "Hello",
        inReplyTo: "<i@x>",
      }),
    );
    expect(a).toBe(b);
  });

  it("produces different serializations for different body text", () => {
    const a = serializePayload(
      buildReplyPayload({
        from: { email: "a@x", name: "A" },
        to: "b@x",
        replyTo: "a@x",
        subject: "S",
        text: "Hello",
        inReplyTo: null,
      }),
    );
    const b = serializePayload(
      buildReplyPayload({
        from: { email: "a@x", name: "A" },
        to: "b@x",
        replyTo: "a@x",
        subject: "S",
        text: "Goodbye",
        inReplyTo: null,
      }),
    );
    expect(a).not.toBe(b);
  });

  it("hashes the body and the full payload deterministically", async () => {
    const payload = buildReplyPayload({
      from: { email: "a@x", name: "A" },
      to: "b@x",
      replyTo: "a@x",
      subject: "S",
      text: "same body",
      inReplyTo: null,
    });
    const bodyHash = await sha256(new TextEncoder().encode(payload.text));
    const payloadHash = await sha256(new TextEncoder().encode(serializePayload(payload)));
    expect(bodyHash).toBe(await sha256(new TextEncoder().encode("same body")));
    expect(payloadHash).toHaveLength(64);
    expect(payloadHash).not.toBe(bodyHash);
  });
});

describe("send-intent send context revalidation guard", () => {
  it("is current when both content revision and latest message id match", () => {
    expect(isSendContextCurrent(5, "msg-latest", 5, "msg-latest")).toBe(true);
    // latestMessageId omitted -> only content revision is checked.
    expect(isSendContextCurrent(5, undefined, 5, "anything")).toBe(true);
    expect(isSendContextCurrent(5, null, 5, "anything")).toBe(true);
  });

  it("rejects a stale content revision (an inbound raced the send)", () => {
    expect(isSendContextCurrent(5, "msg-latest", 6, "msg-latest")).toBe(false);
    expect(isSendContextCurrent(5, undefined, 6, "anything")).toBe(false);
  });

  it("rejects when the latest canonical message id changed", () => {
    expect(isSendContextCurrent(5, "msg-latest", 5, "msg-newer")).toBe(false);
  });
});

describe("send-intent payload R2 key", () => {
  it("derives a deterministic, bounded object key from mailbox and payload hash", () => {
    const key = payloadObjectKey("support", "abc123");
    expect(key).toBe("mailboxes/support/outbound/abc123.json");
    const other = payloadObjectKey("hello", "abc123");
    expect(other).not.toBe(key);
  });
});

describe("uncertain send resubmit safety", () => {
  it("never resubmits an uncertain intent with a provider-accepted message id", () => {
    expect(canResubmitUncertain({ providerMessageId: "p-1", lastErrorCategory: "post_accept" })).toBe(false);
    expect(canResubmitUncertain({ providerMessageId: "p-1", lastErrorCategory: "uncertain" })).toBe(false);
  });

  it("allows resubmit only when the provider has not confirmed acceptance", () => {
    expect(canResubmitUncertain({ providerMessageId: null, lastErrorCategory: "uncertain" })).toBe(true);
    expect(canResubmitUncertain({ providerMessageId: null, lastErrorCategory: "crash_recovery" })).toBe(true);
    expect(canResubmitUncertain({ providerMessageId: null, lastErrorCategory: null })).toBe(true);
  });
});

describe("legacy text-only payload compatibility", () => {
  it("serializes a text-only payload without an html key (legacy format)", () => {
    const payload = buildReplyPayload({
      from: { email: "a@x", name: "A" },
      to: "b@x",
      replyTo: "a@x",
      subject: "S",
      text: "Hello",
      inReplyTo: "<i@x>",
    });
    const legacy = serializePayloadTextOnly(payload);
    expect(legacy).not.toContain('"html"');
    // Legacy order is from, to, replyTo, subject, text, inReplyTo, attachments.
    expect(JSON.parse(legacy)).toEqual({
      from: { email: "a@x", name: "A" },
      to: "b@x",
      replyTo: "a@x",
      subject: "S",
      text: "Hello",
      inReplyTo: "<i@x>",
      attachments: [],
    });
  });

  it("produces the same legacy hash for the same approved text regardless of html", async () => {
    const withHtml = buildReplyPayload({
      from: { email: "a@x", name: "A" },
      to: "b@x",
      replyTo: "a@x",
      subject: "S",
      text: "same body",
      inReplyTo: null,
      html: "<p>same body</p>",
    });
    const withoutHtml = buildReplyPayload({
      from: { email: "a@x", name: "A" },
      to: "b@x",
      replyTo: "a@x",
      subject: "S",
      text: "same body",
      inReplyTo: null,
      html: null,
    });
    expect(serializePayloadTextOnly(withHtml)).toBe(serializePayloadTextOnly(withoutHtml));
    const hashA = await sha256(new TextEncoder().encode(serializePayloadTextOnly(withHtml)));
    const hashB = await sha256(new TextEncoder().encode(serializePayloadTextOnly(withoutHtml)));
    expect(hashA).toBe(hashB);
  });

  it("includes html in the new-format serialization (fixed key order)", async () => {
    const payload = buildReplyPayload({
      from: { email: "a@x", name: "A" },
      to: "b@x",
      replyTo: "a@x",
      subject: "S",
      text: "Hello",
      inReplyTo: null,
      html: "<p>Hello</p>",
    });
    const serialized = serializePayload(payload);
    expect(serialized).toContain('"html":"<p>Hello</p>"');
    // New-format hash differs from the legacy text-only hash for the same body.
    const newHash = await sha256(new TextEncoder().encode(serialized));
    const legacyHash = await sha256(new TextEncoder().encode(serializePayloadTextOnly(payload)));
    expect(newHash).not.toBe(legacyHash);
  });
});

describe("send approval expiry", () => {
  it("exposes a 15 minute approval TTL", () => {
    expect(SEND_APPROVAL_TTL_SECONDS).toBe(15 * 60);
  });

  it("treats a fresh approval as unexpired at the exact boundary", () => {
    const created = 1_000_000;
    expect(approvalIsExpired(created, created + SEND_APPROVAL_TTL_SECONDS)).toBe(false);
  });

  it("expires an approval older than the TTL", () => {
    const created = 1_000_000;
    expect(approvalIsExpired(created, created + SEND_APPROVAL_TTL_SECONDS + 1)).toBe(true);
  });
});

describe("confirm-send decision (two-phase approval)", () => {
  const fresh = { createdAt: 1_000_000, nowEpoch: 1_000_000 + 60 };

  it("sends a valid unexpired approved intent", () => {
    expect(decideConfirmSend({ state: "approved", providerMessageId: null, ...fresh })).toEqual({ action: "send" });
  });

  it("never duplicates an already-accepted intent (replay_accepted)", () => {
    expect(decideConfirmSend({ state: "accepted", providerMessageId: "prov-1", ...fresh })).toEqual({
      action: "replay_accepted",
      providerMessageId: "prov-1",
    });
  });

  it("treats an accepted intent without a provider id as uncertain", () => {
    expect(decideConfirmSend({ state: "accepted", providerMessageId: null, ...fresh })).toEqual({ action: "uncertain" });
  });

  it("returns a conflict while a submit is in flight (submitting)", () => {
    expect(decideConfirmSend({ state: "submitting", providerMessageId: null, ...fresh })).toEqual({ action: "conflict" });
  });

  it("surfaces uncertainty for an unresolved previous send", () => {
    expect(decideConfirmSend({ state: "uncertain", providerMessageId: null, ...fresh })).toEqual({ action: "uncertain" });
  });

  it("expires an approval older than the TTL without sending", () => {
    expect(
      decideConfirmSend({ state: "approved", providerMessageId: null, createdAt: 1_000_000, nowEpoch: 1_000_000 + SEND_APPROVAL_TTL_SECONDS + 1 }),
    ).toEqual({ action: "expired" });
  });

  it("rejects terminal non-approvable states (cancelled/failed)", () => {
    expect(decideConfirmSend({ state: "cancelled", providerMessageId: null, ...fresh }).action).toBe("rejected");
    expect(decideConfirmSend({ state: "failed", providerMessageId: null, ...fresh }).action).toBe("rejected");
  });
});
