import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

import { buildOutboundRouteUpsert } from "./thread-projection";
import {
  nextRouteRepairState,
  resolveOwnerFromSendIntent,
  ROUTE_REPAIR_MAX_ATTEMPTS,
  ROUTE_REPAIR_PENDING,
  ROUTE_REPAIR_RESOLVED,
  ROUTE_REPAIR_UNRESOLVABLE,
} from "./route-repair";

describe("outbound route rebuild (integration)", () => {
  it("re-enqueues an outbound route idempotently (no duplicate rows)", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE outbound_routes (
      provider_message_id TEXT PRIMARY KEY,
      mailbox_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      message_id TEXT,
      created_at INTEGER NOT NULL
    );`);
    const upsert = buildOutboundRouteUpsert();
    const apply = () =>
      db.prepare(upsert).run("provider-1", "m-1", "t-1", "msg-1", 100);
    apply();
    apply(); // retried projection -> idempotent no-op
    const count = db.prepare("SELECT COUNT(*) AS c FROM outbound_routes").get() as { c: number };
    expect(count.c).toBe(1);
    const row = db.prepare("SELECT * FROM outbound_routes").get() as { message_id: string };
    expect(row.message_id).toBe("msg-1");
    db.close();
  });
});

describe("delivery route repair", () => {
  it("resolves the owning thread from a send-intent projection provider id", () => {
    const owner = resolveOwnerFromSendIntent({
      providerMessageId: "provider-1",
      rows: [
        { providerMessageId: "provider-other", threadId: "t-other", mailboxId: "m-other", intentId: "i-other", state: "accepted" },
        { providerMessageId: "provider-1", threadId: "t-1", mailboxId: "m-1", intentId: "i-1", state: "accepted" },
      ],
    });
    expect(owner).toEqual({ threadId: "t-1", mailboxId: "m-1", intentId: "i-1", state: "accepted" });
  });

  it("returns null when the provider id has no send-intent projection (never invents a route)", () => {
    const owner = resolveOwnerFromSendIntent({
      providerMessageId: "provider-missing",
      rows: [{ providerMessageId: "other", threadId: "t", mailboxId: "m", intentId: "i", state: "accepted" }],
    });
    expect(owner).toBeNull();
  });

  it("returns null for an empty provider id", () => {
    expect(resolveOwnerFromSendIntent({ providerMessageId: "", rows: [] })).toBeNull();
  });

  it("stays pending until attempts are exhausted, then surfaces as unresolvable", () => {
    expect(nextRouteRepairState({ resolved: false, attempts: 0 })).toBe(ROUTE_REPAIR_PENDING);
    expect(nextRouteRepairState({ resolved: false, attempts: 5 })).toBe(ROUTE_REPAIR_PENDING);
    expect(nextRouteRepairState({ resolved: false, attempts: ROUTE_REPAIR_MAX_ATTEMPTS })).toBe(ROUTE_REPAIR_UNRESOLVABLE);
    expect(nextRouteRepairState({ resolved: false, attempts: ROUTE_REPAIR_MAX_ATTEMPTS + 3 })).toBe(ROUTE_REPAIR_UNRESOLVABLE);
  });

  it("marks a repair resolved as soon as the route is rebuilt", () => {
    expect(nextRouteRepairState({ resolved: true, attempts: 1 })).toBe(ROUTE_REPAIR_RESOLVED);
  });

  it("never drops a record on an unresolvable path (surfaces instead of discarding)", () => {
    // The state machine always returns a persistent state; there is no "dropped".
    const terminal = [ROUTE_REPAIR_RESOLVED, ROUTE_REPAIR_UNRESOLVABLE];
    expect(terminal).toContain(nextRouteRepairState({ resolved: false, attempts: ROUTE_REPAIR_MAX_ATTEMPTS }));
  });
});