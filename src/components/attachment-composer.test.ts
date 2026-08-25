import { describe, expect, it } from "vitest";

import {
  attachmentTotalBytes,
  formatBytes,
  MAX_OUTBOUND_ATTACHMENTS,
  MAX_OUTBOUND_TOTAL_BYTES,
  MAX_UPLOAD_ATTACHMENT_BYTES,
  selectAttachmentsForUpload,
  type PendingAttachment,
} from "./attachment-composer";

describe("formatBytes", () => {
  it("returns an empty string for null or negative sizes", () => {
    expect(formatBytes(null)).toBe("");
    expect(formatBytes(-1)).toBe("");
  });

  it("formats bytes, kilobytes, and megabytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(500)).toBe("500 B");
    expect(formatBytes(1536)).toBe("2 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});

describe("selectAttachmentsForUpload", () => {
  it("accepts files within the count and size limits", () => {
    const files = [new File(["a"], "a.txt"), new File(["b"], "b.txt")];
    const result = selectAttachmentsForUpload(files, 0, 0);
    expect(result.accepted).toHaveLength(2);
    expect(result.rejected).toHaveLength(0);
  });

  it("rejects files larger than the per-file limit", () => {
    const oversized = new File(
      [new Uint8Array(MAX_UPLOAD_ATTACHMENT_BYTES + 1)],
      "big.bin",
    );
    const result = selectAttachmentsForUpload([oversized], 0, 0);
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toContain("5 MiB");
  });

  it("enforces the maximum attachment count as a UX gate", () => {
    const files = Array.from({ length: 3 }, (_, index) =>
      new File(["x"], `${index}.txt`),
    );
    const result = selectAttachmentsForUpload(files, MAX_OUTBOUND_ATTACHMENTS - 1, 0);
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(2);
    expect(result.rejected[0].reason).toContain("32");
  });

  it("enforces the 5 MiB total attachment budget in selection order", () => {
    const small = new File([new Uint8Array(1024)], "small.bin");
    const big = new File([new Uint8Array(MAX_OUTBOUND_TOTAL_BYTES - 1024)], "big.bin");
    const extra = new File([new Uint8Array(1024)], "extra.bin");
    const result = selectAttachmentsForUpload([small, big, extra], 0, 0);
    expect(result.accepted.map((f) => f.name)).toEqual(["small.bin", "big.bin"]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].file.name).toBe("extra.bin");
    expect(result.rejected[0].reason).toContain("Total attachments exceed 5 MiB");
  });

  it("partially accepts later small files that still fit the remaining budget", () => {
    const nearLimit = MAX_OUTBOUND_TOTAL_BYTES - 1024;
    const big = new File([new Uint8Array(nearLimit)], "big.bin");
    const medium = new File([new Uint8Array(1536)], "medium.bin");
    const small = new File([new Uint8Array(512)], "small.bin");
    const result = selectAttachmentsForUpload([big, medium, small], 0, 0);
    expect(result.accepted.map((f) => f.name)).toEqual(["big.bin", "small.bin"]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].file.name).toBe("medium.bin");
  });

  it("still accepts valid files when mixed with oversized ones", () => {
    const valid = new File(["ok"], "ok.txt");
    const oversized = new File([new Uint8Array(MAX_UPLOAD_ATTACHMENT_BYTES + 1)], "big.bin");
    const result = selectAttachmentsForUpload([valid, oversized], 0, 0);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].name).toBe("ok.txt");
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].file.name).toBe("big.bin");
  });
});

describe("attachmentTotalBytes", () => {
  it("sums declared file sizes for pending attachments", () => {
    const attachments: PendingAttachment[] = [
      { clientId: "a", file: new File(["abc"], "a.txt"), handle: null, status: "pending", error: null },
      { clientId: "b", file: new File(["xyz"], "b.txt"), handle: null, status: "uploading", error: null },
    ];
    expect(attachmentTotalBytes(attachments)).toBe(6);
  });

  it("prefers the uploaded handle size when available", () => {
    const attachment: PendingAttachment = {
      clientId: "a",
      file: new File(["abc"], "a.txt"),
      handle: { objectKey: "k", filename: "a.txt", mimeType: "text/plain", size: 99, checksum: "c".repeat(64), disposition: "attachment" },
      status: "done",
      error: null,
    };
    expect(attachmentTotalBytes([attachment])).toBe(99);
  });
});
