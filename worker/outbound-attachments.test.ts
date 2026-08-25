import { describe, expect, it } from "vitest";

import { sha256 } from "./email-utils";
import {
  buildEmailServiceAttachments,
  checkAttachmentBudget,
  checkUploadContentLength,
  checkUploadFileSize,
  isMailboxOwnedObjectKey,
  MAX_OUTBOUND_ATTACHMENTS,
  MAX_OUTBOUND_TOTAL_BYTES,
  MAX_UPLOAD_ATTACHMENT_BYTES,
  normalizeAttachmentHandle,
  outboundAttachmentObjectKey,
  parseOutboundAttachmentObjectKey,
  sanitizeAttachmentFilename,
  sortAttachmentHandles,
  verifyOutboundAttachmentBytes,
  type OutboundAttachmentHandle,
} from "./outbound-attachments";

describe("outbound attachment object keys", () => {
  const checksum = "a".repeat(64);

  it("derives deterministic mailbox-scoped R2 keys", () => {
    const key = outboundAttachmentObjectKey("mb-support", checksum, 0);
    expect(key).toBe(`mailboxes/mb-support/outbound-attachments/${checksum}/0`);
    const otherMailbox = outboundAttachmentObjectKey("mb-billing", checksum, 0);
    expect(otherMailbox).not.toBe(key);
  });

  it("parses valid exact outbound attachment keys", () => {
    const parsed = parseOutboundAttachmentObjectKey(
      `mailboxes/mb-support/outbound-attachments/${checksum}/0`,
    );
    expect(parsed).toEqual({ mailboxId: "mb-support", checksum, index: 0 });
  });

  it("rejects keys that are not exact outbound attachment keys", () => {
    expect(parseOutboundAttachmentObjectKey("mailboxes/mb-support/outbound-attachments/abc/0")).toBeNull();
    expect(parseOutboundAttachmentObjectKey(`mailboxes/mb-support/outbound-attachments/${checksum}`)).toBeNull();
    expect(parseOutboundAttachmentObjectKey("mailboxes/mb-support/attachments/abc/0")).toBeNull();
    expect(parseOutboundAttachmentObjectKey("inbound/abc")).toBeNull();
    expect(parseOutboundAttachmentObjectKey("")).toBeNull();
  });

  it("identifies only exact outbound attachment keys for the named mailbox", () => {
    expect(
      isMailboxOwnedObjectKey(`mailboxes/mb-support/outbound-attachments/${checksum}/0`, "mb-support"),
    ).toBe(true);
    expect(
      isMailboxOwnedObjectKey(`mailboxes/mb-billing/outbound-attachments/${checksum}/0`, "mb-support"),
    ).toBe(false);
    expect(
      isMailboxOwnedObjectKey("mailboxes/mb-support/attachments/abc/0", "mb-support"),
    ).toBe(false);
    expect(isMailboxOwnedObjectKey("inbound/abc", "mb-support")).toBe(false);
  });
});

describe("outbound attachment handle normalization", () => {
  it("accepts a valid handle", () => {
    const checksum = "a".repeat(64);
    const handle = normalizeAttachmentHandle({
      objectKey: `mailboxes/mb-support/outbound-attachments/${checksum}/0`,
      filename: "report.pdf",
      mimeType: "application/pdf",
      size: 1234,
      checksum,
      disposition: "attachment",
    });
    expect(handle).not.toBeNull();
    expect(handle?.checksum).toBe(checksum);
    expect(handle?.disposition).toBe("attachment");
  });

  it("rejects invalid checksums", () => {
    expect(
      normalizeAttachmentHandle({
        objectKey: "mailboxes/mb-support/outbound-attachments/too-short/0",
        filename: "report.pdf",
        mimeType: "application/pdf",
        size: 1234,
        checksum: "too-short",
        disposition: "attachment",
      }),
    ).toBeNull();
  });

  it("rejects negative sizes", () => {
    const checksum = "a".repeat(64);
    expect(
      normalizeAttachmentHandle({
        objectKey: `mailboxes/mb-support/outbound-attachments/${checksum}/0`,
        filename: "report.pdf",
        mimeType: "application/pdf",
        size: -1,
        checksum,
        disposition: "attachment",
      }),
    ).toBeNull();
  });

  it("rejects non-objects", () => {
    expect(normalizeAttachmentHandle(null)).toBeNull();
    expect(normalizeAttachmentHandle("string")).toBeNull();
    expect(normalizeAttachmentHandle(42)).toBeNull();
  });
});

describe("outbound attachment budget", () => {
  const checksum = "a".repeat(64);
  const makeHandle = (size: number): ReturnType<typeof normalizeAttachmentHandle> & {} => ({
    objectKey: `mailboxes/mb-support/outbound-attachments/${size}/0`,
    filename: "f.bin",
    mimeType: "application/octet-stream",
    size,
    checksum,
    disposition: "attachment" as const,
  });

  it("passes when total text + html + attachments is within budget", () => {
    const handles = [makeHandle(100), makeHandle(200)];
    const result = checkAttachmentBudget(handles, 50, 50);
    expect(result.ok).toBe(true);
    // `totalAttachmentBytes` is raw; `totalBytes` uses base64-encoded sizes.
    expect(result.totalAttachmentBytes).toBe(300);
    expect(result.totalBytes).toBe(
      50 + 50 + Math.ceil(100 / 3) * 4 + Math.ceil(200 / 3) * 4,
    );
  });

  it("rejects more than 32 attachments", () => {
    const handles = Array.from({ length: 33 }, (_, i) => makeHandle(1));
    const result = checkAttachmentBudget(handles, 0, 0);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("32");
  });

  it("rejects total message/attachment size over 5 MiB", () => {
    const handles = [makeHandle(MAX_OUTBOUND_TOTAL_BYTES - 100)];
    const result = checkAttachmentBudget(handles, 50, 100);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("exceeds");
  });

  it("rejects raw attachment sizes whose base64 encoding would exceed the budget alone", () => {
    const handles = [makeHandle(MAX_OUTBOUND_TOTAL_BYTES)];
    const result = checkAttachmentBudget(handles, 0, 0);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("exceeds");
  });

  it("accepts a raw attachment whose base64 encoding exactly fits the budget", () => {
    const handles = [makeHandle((MAX_OUTBOUND_TOTAL_BYTES / 4) * 3)];
    const result = checkAttachmentBudget(handles, 0, 0);
    expect(result.ok).toBe(true);
  });
});

describe("outbound attachment sorting", () => {
  it("sorts handles deterministically by object key", () => {
    const checksum = "a".repeat(64);
    const a = {
      objectKey: "mailboxes/mb-support/outbound-attachments/z/0",
      filename: "z.txt",
      mimeType: "text/plain",
      size: 1,
      checksum,
      disposition: "attachment" as const,
    };
    const b = {
      objectKey: "mailboxes/mb-support/outbound-attachments/a/0",
      filename: "a.txt",
      mimeType: "text/plain",
      size: 1,
      checksum,
      disposition: "attachment" as const,
    };
    const sorted = sortAttachmentHandles([a, b]);
    expect(sorted[0].filename).toBe("a.txt");
    expect(sorted[1].filename).toBe("z.txt");
  });
});

describe("Email Service attachment mapping", () => {
  it("maps handles to Email Service attachments using exact verified bytes", () => {
    const checksum = "a".repeat(64);
    const handle = {
      objectKey: "mailboxes/mb-support/outbound-attachments/abc/0",
      filename: "report.pdf",
      mimeType: "application/pdf",
      size: 5,
      checksum,
      disposition: "attachment" as const,
    };
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const mapped = buildEmailServiceAttachments([handle], new Map([[handle.objectKey, bytes]]));
    expect(mapped).toHaveLength(1);
    expect(mapped[0].disposition).toBe("attachment");
    expect(mapped[0].filename).toBe("report.pdf");
    expect(mapped[0].type).toBe("application/pdf");
    expect(mapped[0].content).toBe(bytes);
  });

  it("sanitizes filenames before mapping", () => {
    const checksum = "a".repeat(64);
    const handle = {
      objectKey: "mailboxes/mb-support/outbound-attachments/abc/0",
      filename: "../../evil.exe",
      mimeType: "application/octet-stream",
      size: 1,
      checksum,
      disposition: "attachment" as const,
    };
    const mapped = buildEmailServiceAttachments([handle], new Map([[handle.objectKey, new Uint8Array([1])]]));
    expect(mapped[0].filename).toBe("evil.exe");
  });

  it("throws when exact bytes are missing", () => {
    const checksum = "a".repeat(64);
    const handle = {
      objectKey: "mailboxes/mb-support/outbound-attachments/abc/0",
      filename: "x.txt",
      mimeType: "text/plain",
      size: 1,
      checksum,
      disposition: "attachment" as const,
    };
    expect(() => buildEmailServiceAttachments([handle], new Map())).toThrow("missing");
  });
});

describe("upload size gates", () => {
  it("allows Content-Length within the limit plus overhead", () => {
    expect(checkUploadContentLength(String(MAX_UPLOAD_ATTACHMENT_BYTES)).ok).toBe(true);
    expect(checkUploadContentLength(String(MAX_UPLOAD_ATTACHMENT_BYTES + 512)).ok).toBe(true);
  });

  it("rejects Content-Length that exceeds limit plus overhead", () => {
    const result = checkUploadContentLength(String(MAX_UPLOAD_ATTACHMENT_BYTES + 2048));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("Upload too large");
  });

  it("allows missing or malformed Content-Length headers", () => {
    expect(checkUploadContentLength(null).ok).toBe(true);
    expect(checkUploadContentLength(undefined).ok).toBe(true);
    expect(checkUploadContentLength("not-a-number").ok).toBe(true);
  });

  it("allows file sizes within the limit", () => {
    expect(checkUploadFileSize(MAX_UPLOAD_ATTACHMENT_BYTES).ok).toBe(true);
    expect(checkUploadFileSize(1).ok).toBe(true);
  });

  it("rejects file sizes over the limit", () => {
    const result = checkUploadFileSize(MAX_UPLOAD_ATTACHMENT_BYTES + 1);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("Attachment exceeds 5 MiB");
  });
});

describe("outbound attachment byte verification", () => {
  const checksum = "a".repeat(64);
  const makeHandle = (size: number, checksumOverride?: string): OutboundAttachmentHandle => ({
    objectKey: `mailboxes/mb-support/outbound-attachments/${checksumOverride ?? checksum}/0`,
    filename: "f.bin",
    mimeType: "application/octet-stream",
    size,
    checksum: checksumOverride ?? checksum,
    disposition: "attachment",
  });

  it("passes when size and checksum match", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const handle = makeHandle(3, await sha256(bytes));
    const result = await verifyOutboundAttachmentBytes(handle, bytes);
    expect(result.ok).toBe(true);
  });

  it("fails when byte length does not match handle.size", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const handle = makeHandle(2);
    const result = await verifyOutboundAttachmentBytes(handle, bytes);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("Attachment size mismatch");
  });

  it("fails when checksum does not match", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const handle = makeHandle(3);
    const result = await verifyOutboundAttachmentBytes(handle, bytes);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("Attachment checksum mismatch");
  });
});

describe("outbound filename sanitization", () => {
  it("strips control characters and path components", () => {
    expect(sanitizeAttachmentFilename("..\\..\\evil.exe")).toBe("evil.exe");
    expect(sanitizeAttachmentFilename("/etc/passwd")).toBe("passwd");
    expect(sanitizeAttachmentFilename("report\u0000.pdf")).toBe("report.pdf");
    expect(sanitizeAttachmentFilename("line\r\n.txt")).toBe("line.txt");
  });

  it("falls back to a safe name", () => {
    expect(sanitizeAttachmentFilename("")).toBe("attachment");
    expect(sanitizeAttachmentFilename(null)).toBe("attachment");
  });
});
