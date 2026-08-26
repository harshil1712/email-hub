import { describe, expect, it } from "vitest";

import {
  attachSnippets,
  capSearchResults,
  mergeSearchResults,
  type FullBodyHit,
  type ThreadSearchResult,
} from "./search-results";

function summary(threadId: string, subject: string, snippet = "preview"): ThreadSearchResult {
  return {
    threadId,
    mailboxId: "support",
    mailboxName: "Atlas Support",
    mailboxColor: "#ef6c35",
    subject,
    participantName: null,
    participantAddress: "casey@example.net",
    preview: "preview",
    snippet,
    messageCount: 1,
    status: "active",
    updatedAt: "2026-08-06T00:00:00Z",
  };
}

describe("full-body authorization, snippet attach, and merge", () => {
  it("attaches a full-body snippet to an already-authorized D1 summary row", () => {
    const authorized = [summary("a", "Alpha"), summary("b", "Beta")];
    const hits: FullBodyHit[] = [
      { threadId: "a", messageId: "m1", snippet: "alpha body" },
      { threadId: "b", messageId: "m2", snippet: "beta body" },
    ];
    const attached = attachSnippets(authorized, hits);
    expect(attached.find((r) => r.threadId === "a")?.snippet).toBe("alpha body");
    expect(attached.find((r) => r.threadId === "b")?.snippet).toBe("beta body");
  });

  it("keeps the canonical snippet when a summary row has no matching hit", () => {
    const authorized = [summary("a", "Alpha", "canonical preview")];
    const attached = attachSnippets(authorized, [{ threadId: "b", messageId: "m", snippet: "other" }]);
    expect(attached.find((r) => r.threadId === "a")?.snippet).toBe("canonical preview");
  });

  it("merges authorized full-body rows into metadata by thread id", () => {
    const metadata = [summary("a", "Alpha"), summary("b", "Beta")];
    const fullBody = attachSnippets(
      [summary("a", "Alpha"), summary("b", "Beta")],
      [
        { threadId: "a", messageId: "m1", snippet: "alpha snippet" },
        { threadId: "b", messageId: "m2", snippet: "beta snippet" },
      ],
    );
    const merged = mergeSearchResults(metadata, fullBody);
    expect(merged.map((r) => r.threadId)).toEqual(["a", "b"]);
    expect(merged.find((r) => r.threadId === "a")?.snippet).toBe("alpha snippet");
    expect(merged.find((r) => r.threadId === "b")?.snippet).toBe("beta snippet");
  });

  it("keeps a full-body-only thread with its REAL D1 summary fields, never a fabricated blank row", () => {
    const metadata = [summary("a", "Alpha")];
    // 'c' was re-authorized through D1 (real summary), not present in metadata.
    const fullBody = attachSnippets(
      [summary("c", "Gamma", "")],
      [{ threadId: "c", messageId: "m3", snippet: "full-body only" }],
    );
    const merged = mergeSearchResults(metadata, fullBody);
    expect(merged).toHaveLength(2);
    const c = merged.find((r) => r.threadId === "c");
    expect(c?.subject).toBe("Gamma"); // real field, not blank
    expect(c?.mailboxName).toBe("Atlas Support"); // real field, not blank
    expect(c?.snippet).toBe("full-body only");
  });

  it("deduplicates by thread id, preferring metadata fields and the full-body snippet", () => {
    const metadata = [summary("a", "Alpha", "meta preview")];
    const fullBody = attachSnippets(
      [summary("a", "Alpha", "canonical preview")],
      [
        { threadId: "a", messageId: "m1", snippet: "dup 1" },
        { threadId: "a", messageId: "m2", snippet: "dup 2" },
      ],
    );
    const merged = mergeSearchResults(metadata, fullBody);
    expect(merged).toHaveLength(1);
    expect(merged[0].subject).toBe("Alpha");
    expect(merged[0].snippet).toBe("dup 2");
  });

  it("returns metadata unchanged when there are no full-body summaries", () => {
    const metadata = [summary("a", "Alpha")];
    expect(mergeSearchResults(metadata, [])).toEqual(metadata);
  });

  it("caps a merged first page to at most the limit", () => {
    const metadata = [summary("a", "Alpha"), summary("b", "Beta"), summary("c", "Gamma")];
    const fullBody = attachSnippets(
      [summary("d", "Delta"), summary("e", "Epsilon")],
      [
        { threadId: "d", messageId: "m4", snippet: "delta body" },
        { threadId: "e", messageId: "m5", snippet: "epsilon body" },
      ],
    );
    const merged = mergeSearchResults(metadata, fullBody);
    expect(merged).toHaveLength(5);
    // The first page may gain full-body-only threads; capping keeps the response
    // bounded to the requested limit and never returns a misleading cursor.
    const capped = capSearchResults(merged, 3);
    expect(capped).toHaveLength(3);
    expect(capped.map((r) => r.threadId)).toEqual(["a", "b", "c"]);
  });

  it("never returns more rows than the limit", () => {
    const many = Array.from({ length: 12 }, (_, i) => summary(`t${i}`, `T${i}`));
    expect(capSearchResults(many, 5)).toHaveLength(5);
    expect(capSearchResults(many, 10)).toHaveLength(10);
  });

  it("returns all rows when the set is within the limit", () => {
    const few = [summary("a", "Alpha"), summary("b", "Beta")];
    expect(capSearchResults(few, 5)).toHaveLength(2);
  });
});