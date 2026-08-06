import { describe, expect, it } from "vitest";

import {
  buildAttachmentResponseHeaders,
  classifyMediaType,
  encodeRfc5987Filename,
  isInlinePreviewSafe,
  planAttachmentExtraction,
  sanitizeAttachmentFilename,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "./attachments";

const fakeSha = async (bytes: Uint8Array): Promise<string> => `sha-${bytes.byteLength}`;

describe("attachment extraction planning", () => {
  it("retains metadata and stores bytes within per-message and per-file limits", async () => {
    const plans = await planAttachmentExtraction(
      [
        { filename: "a.png", mimeType: "image/png", size: 3, contentId: null, disposition: "attachment", content: new Uint8Array([1, 2, 3]) },
        { filename: "b.pdf", mimeType: "application/pdf", size: 2, contentId: null, disposition: "attachment", content: new Uint8Array([4, 5]) },
      ],
      { computeChecksum: fakeSha },
    );
    expect(plans).toHaveLength(2);
    expect(plans[0].checksum).toBe("sha-3");
    expect(plans[0].extractionError).toBeNull();
    expect(plans[0].objectKeyIndex).toBe(0);
    expect(plans[1].checksum).toBe("sha-2");
    expect(plans[1].extractionError).toBeNull();
    expect(plans[1].objectKeyIndex).toBe(1);
  });

  it("is deterministic across retries for the same input", async () => {
    const input = [
      { filename: "a", mimeType: "text/plain", size: 1, contentId: null, disposition: "attachment" as const, content: new Uint8Array([7]) },
      { filename: "b", mimeType: "text/plain", size: 4, contentId: null, disposition: "attachment" as const, content: new Uint8Array([8, 9, 10, 11]) },
    ];
    const a = await planAttachmentExtraction(input, { computeChecksum: fakeSha });
    const b = await planAttachmentExtraction(input, { computeChecksum: fakeSha });
    expect(a).toEqual(b);
  });

  it("drops bytes with a safe category when a single file exceeds the byte limit", async () => {
    const plans = await planAttachmentExtraction(
      [{ filename: "big.bin", mimeType: "application/octet-stream", size: 100, contentId: null, disposition: "attachment", content: new Uint8Array(100) }],
      { maxFileBytes: 50, computeChecksum: fakeSha },
    );
    expect(plans[0].content).toBeNull();
    expect(plans[0].extractionError).toBe("too_large");
    expect(plans[0].checksum).toBeNull();
    // Metadata is retained even when bytes are dropped.
    expect(plans[0].filename).toBe("big.bin");
  });

  it("drops bytes with a safe category when the cumulative total exceeds the limit", async () => {
    const plans = await planAttachmentExtraction(
      [
        { filename: "a", mimeType: "text/plain", size: 40, contentId: null, disposition: "attachment", content: new Uint8Array(40) },
        { filename: "b", mimeType: "text/plain", size: 30, contentId: null, disposition: "attachment", content: new Uint8Array(30) },
      ],
      { maxTotalBytes: 60, computeChecksum: fakeSha },
    );
    expect(plans[0].extractionError).toBeNull();
    expect(plans[1].content).toBeNull();
    expect(plans[1].extractionError).toBe("total_exceeded");
  });

  it("drops bytes with a safe category past the per-message count limit", async () => {
    const many = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 2 }, (_, i) => ({
      filename: `f${i}`,
      mimeType: "text/plain",
      size: 1,
      contentId: null,
      disposition: "attachment" as const,
      content: new Uint8Array([i]),
    }));
    const plans = await planAttachmentExtraction(many, { computeChecksum: fakeSha });
    expect(plans).toHaveLength(many.length);
    expect(plans[0].extractionError).toBeNull();
    expect(plans[MAX_ATTACHMENTS_PER_MESSAGE].extractionError).toBe("count_exceeded");
    expect(plans[MAX_ATTACHMENTS_PER_MESSAGE].content).toBeNull();
  });

  it("treats a non-binary (string) body as absent with a safe category", async () => {
    const plans = await planAttachmentExtraction(
      [{ filename: "inline.txt", mimeType: "text/plain", size: null, contentId: null, disposition: "attachment", content: null }],
      { computeChecksum: fakeSha },
    );
    expect(plans[0].content).toBeNull();
    expect(plans[0].extractionError).toBe("non_binary");
    expect(plans[0].checksum).toBeNull();
  });

  it("keeps a stable object-key index even when an earlier attachment is dropped", async () => {
    // First attachment too large -> dropped; second kept must map to index 1 in
    // the deterministic key, never collapse to 0 (which would collide with the
    // dropped attachment's potential object).
    const plans = await planAttachmentExtraction(
      [
        { filename: "big", mimeType: "application/octet-stream", size: 100, contentId: null, disposition: "attachment", content: new Uint8Array(100) },
        { filename: "kept", mimeType: "image/png", size: 3, contentId: null, disposition: "attachment", content: new Uint8Array([1, 2, 3]) },
      ],
      { maxFileBytes: 50, computeChecksum: fakeSha },
    );
    expect(plans[0].extractionError).toBe("too_large");
    expect(plans[0].objectKeyIndex).toBe(0);
    expect(plans[1].extractionError).toBeNull();
    expect(plans[1].objectKeyIndex).toBe(1);
  });
});

describe("attachment media classification", () => {
  it("classifies images, pdfs, archives, scripts, html, and unknown types", () => {
    expect(classifyMediaType("image/png")).toBe("image");
    expect(classifyMediaType("application/pdf")).toBe("pdf");
    expect(classifyMediaType("application/zip")).toBe("archive");
    expect(classifyMediaType("application/x-7z-compressed")).toBe("archive");
    expect(classifyMediaType("text/javascript")).toBe("script");
    expect(classifyMediaType("application/x-msdownload")).toBe("script");
    expect(classifyMediaType("text/html")).toBe("html");
    expect(classifyMediaType("application/octet-stream")).toBe("unknown");
    expect(classifyMediaType("text/plain")).toBe("text");
  });

  it("allows inline preview only for the conservative image/pdf allowlist", () => {
    expect(isInlinePreviewSafe("image/png")).toBe(true);
    expect(isInlinePreviewSafe("image/jpeg")).toBe(true);
    expect(isInlinePreviewSafe("image/gif")).toBe(true);
    expect(isInlinePreviewSafe("image/webp")).toBe(true);
    expect(isInlinePreviewSafe("application/pdf")).toBe(true);
    // SVG can carry scripts -> never inline.
    expect(isInlinePreviewSafe("image/svg+xml")).toBe(false);
    // HTML/scripts/archives/unknown -> never inline.
    expect(isInlinePreviewSafe("text/html")).toBe(false);
    expect(isInlinePreviewSafe("text/javascript")).toBe(false);
    expect(isInlinePreviewSafe("application/zip")).toBe(false);
    expect(isInlinePreviewSafe("application/octet-stream")).toBe(false);
    // Case-insensitive.
    expect(isInlinePreviewSafe("IMAGE/PNG")).toBe(true);
  });
});

describe("attachment filename safety", () => {
  it("strips control characters and path components", () => {
    expect(sanitizeAttachmentFilename("..\\..\\evil.exe")).toBe("evil.exe");
    expect(sanitizeAttachmentFilename("/etc/passwd")).toBe("passwd");
    expect(sanitizeAttachmentFilename("report\u0000.pdf")).toBe("report.pdf");
    expect(sanitizeAttachmentFilename("line\r\ninjection")).toBe("lineinjection");
    expect(sanitizeAttachmentFilename("  spaced name.txt  ")).toBe("spaced name.txt");
  });

  it("falls back to a safe name when empty", () => {
    expect(sanitizeAttachmentFilename("")).toBe("attachment");
    expect(sanitizeAttachmentFilename(null)).toBe("attachment");
    expect(sanitizeAttachmentFilename("   ")).toBe("attachment");
  });

  it("bounds the length", () => {
    const long = "x".repeat(400);
    expect(sanitizeAttachmentFilename(long).length).toBeLessThanOrEqual(255);
  });

  it("encodes RFC 5987 filename parameters", () => {
    expect(encodeRfc5987Filename("résumé.pdf")).toContain("%C3%A9");
    expect(encodeRfc5987Filename("a b.txt")).toBe("a%20b.txt");
  });
});

describe("attachment response headers (download/preview)", () => {
  it("serves inline-safe types inline with their real MIME + nosniff + CSP", () => {
    const headers = buildAttachmentResponseHeaders({
      mimeType: "image/png",
      filename: "photo.png",
      disposition: "inline",
    });
    expect(headers["content-type"]).toBe("image/png");
    expect(headers["content-disposition"]).toMatch(/^inline;/);
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["content-security-policy"]).toContain("default-src 'none'");
  });

  it("forces active/unknown content to octet-stream with attachment disposition", () => {
    for (const mime of ["text/html", "image/svg+xml", "text/javascript", "application/zip", "application/octet-stream"]) {
      const headers = buildAttachmentResponseHeaders({ mimeType: mime, filename: "x", disposition: "inline" });
      expect(headers["content-type"]).toBe("application/octet-stream");
      expect(headers["content-disposition"]).toMatch(/^attachment;/);
    }
  });

  it("sanitizes the filename in content-disposition and prevents header injection", () => {
    const headers = buildAttachmentResponseHeaders({ mimeType: "text/plain", filename: "bad\r\nX-Evil: 1.txt", disposition: "attachment" });
    // CR/LF stripped, so no injected header line can appear as a separate field.
    expect(headers["content-disposition"]).not.toMatch(/[\r\n]/);
    // The whole value must be a single quoted parameter (the colon content stays
    // inside the filename value, not as a new header).
    expect(headers["content-disposition"]).toMatch(/^attachment; filename="/);
    expect(headers["content-disposition"]).not.toMatch(/[\r\n]X-Evil/);
  });

  it("applies private cache-control", () => {
    const headers = buildAttachmentResponseHeaders({ mimeType: "application/pdf", filename: "a.pdf" });
    expect(headers["cache-control"]).toBe("private, max-age=0");
  });
});