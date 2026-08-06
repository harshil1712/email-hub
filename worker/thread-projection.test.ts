import { describe, expect, it } from "vitest";

import {
  buildAuditInsert,
  buildOutboundRouteUpsert,
  buildThreadProjectionUpsert,
  compareOutboxBySequence,
  deriveSearchCoverage,
  searchOutboxIdempotencyKey,
  shouldApplyProjection,
  PROJECTION_KIND_AUDIT,
  PROJECTION_KIND_MESSAGE_ROUTE,
  PROJECTION_KIND_OUTBOUND_ROUTE,
  PROJECTION_KIND_SEARCH_DOCUMENT,
  PROJECTION_KIND_THREAD,
} from "./thread-projection";

describe("thread projection monotonic helpers", () => {
  it("applies a projection when no stored sequence exists", () => {
    expect(shouldApplyProjection(1, null)).toBe(true);
    expect(shouldApplyProjection(1, undefined)).toBe(true);
  });

  it("applies a projection only when the incoming sequence is strictly newer", () => {
    expect(shouldApplyProjection(2, 1)).toBe(true);
    expect(shouldApplyProjection(1, 1)).toBe(false);
    expect(shouldApplyProjection(1, 2)).toBe(false);
  });

  it("never lets an older retry overwrite a newer projection", () => {
    expect(shouldApplyProjection(3, 5)).toBe(false);
  });

  it("sorts outbox rows by ascending projection sequence", () => {
    const rows = [
      { sequence: 3 },
      { sequence: 1 },
      { sequence: 2 },
    ];
    expect(rows.sort(compareOutboxBySequence).map((r) => r.sequence)).toEqual([1, 2, 3]);
  });

  it("declares the five projection kinds", () => {
    expect(PROJECTION_KIND_THREAD).toBe("thread");
    expect(PROJECTION_KIND_MESSAGE_ROUTE).toBe("message_route");
    expect(PROJECTION_KIND_OUTBOUND_ROUTE).toBe("outbound_route");
    expect(PROJECTION_KIND_AUDIT).toBe("audit");
    expect(PROJECTION_KIND_SEARCH_DOCUMENT).toBe("search_document");
  });

  it("derives contiguous search coverage from the first pending message sequence", () => {
    // No pending rows -> every message is indexed.
    expect(deriveSearchCoverage({ pendingMessageSeqs: [], contentRevision: 3 })).toEqual({
      searchStatus: "indexed",
      searchIndexRevision: 3,
    });
    // Only the last message pending: 1..2 are contiguously indexed.
    expect(deriveSearchCoverage({ pendingMessageSeqs: [3], contentRevision: 3 })).toEqual({
      searchStatus: "indexing",
      searchIndexRevision: 2,
    });
    // The very first message pending means nothing is contiguously indexed yet,
    // but that is still `indexing`, never `failed` (failed is reserved for real
    // retry exhaustion or operator state, which the caller sets independently).
    expect(deriveSearchCoverage({ pendingMessageSeqs: [1], contentRevision: 3 })).toEqual({
      searchStatus: "indexing",
      searchIndexRevision: 0,
    });
    // A later success must NOT mask an earlier pending row: seq 3 pending but
    // 4,5 succeeded still leaves coverage at 2.
    expect(deriveSearchCoverage({ pendingMessageSeqs: [3, 5], contentRevision: 5 })).toEqual({
      searchStatus: "indexing",
      searchIndexRevision: 2,
    });
    // Pending rows further out allow more contiguous coverage.
    expect(deriveSearchCoverage({ pendingMessageSeqs: [4], contentRevision: 4 })).toEqual({
      searchStatus: "indexing",
      searchIndexRevision: 3,
    });
  });

  it("builds a deterministic search outbox idempotency key per message and revision", () => {
    expect(searchOutboxIdempotencyKey("m1", 3)).toBe("search:m1:3");
    expect(searchOutboxIdempotencyKey("m1", 3)).toBe(searchOutboxIdempotencyKey("m1", 3));
    // A reindex at a newer revision is a different idempotency key.
    expect(searchOutboxIdempotencyKey("m1", 4)).not.toBe(searchOutboxIdempotencyKey("m1", 3));
    // Different messages never collide.
    expect(searchOutboxIdempotencyKey("m2", 3)).not.toBe(searchOutboxIdempotencyKey("m1", 3));
  });

  it("builds a monotonic thread upsert with 14 bound columns", () => {
    const sql = buildThreadProjectionUpsert();
    const placeholders = (sql.match(/\?/g) ?? []).length;
    // thread_id, mailbox_id, subject, participant_name, participant_address,
    // preview, unread, message_count, status, agent_content_revision,
    // agent_state_revision, projection_sequence, updated_at, created_at
    expect(placeholders).toBe(14);
  });

  it("guards the thread upsert with a monotonic projection-sequence condition", () => {
    const sql = buildThreadProjectionUpsert();
    expect(sql).toMatch(/WHERE threads\.projection_sequence < excluded\.projection_sequence/);
    expect(sql).toMatch(/ON CONFLICT\(id\) DO UPDATE/);
  });

  it("builds an idempotent outbound route upsert on provider_message_id", () => {
    const sql = buildOutboundRouteUpsert();
    expect(sql).toMatch(/INSERT INTO outbound_routes/);
    expect(sql).toMatch(/ON CONFLICT\(provider_message_id\) DO NOTHING/);
  });

  it("builds an idempotent audit insert on (mailbox_id, action, idempotency_key)", () => {
    const sql = buildAuditInsert();
    expect(sql).toMatch(/INSERT INTO audit_events/);
    expect(sql).toMatch(/canonical_message_id/);
    expect(sql).toMatch(/ON CONFLICT\(mailbox_id, action, idempotency_key\) DO NOTHING/);
  });
});