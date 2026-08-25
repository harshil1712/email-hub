/**
 * Pure helpers and types for human-approved outbound attachments. Bytes live in
 * R2, never in ThreadAgent SQLite. Handles are typed, mailbox-scoped, and
 * checksummed so the immutable approved payload hash covers them and tampering
 * (cross-mailbox object keys, checksum mismatch) is rejected before Email
 * Service is called.
 *
 * Kept free of any `agents` or `drizzle` import so the limit/budget/tamper
 * checks and Email Service mapping are unit-testable in a plain Node
 * environment.
 */

import { sha256 } from "./email-utils";

/** Max outbound attachments per message. */
export const MAX_OUTBOUND_ATTACHMENTS = 32;

/**
 * Conservative total message/attachment budget enforced before Email Service is
 * called. Includes text + html bodies plus every declared attachment size.
 */
export const MAX_OUTBOUND_TOTAL_BYTES = 5 * 1024 * 1024;

/**
 * Conservative per-file upload limit. Enforced before `file.arrayBuffer()` is
 * called and after parsing via `file.size`.
 */
export const MAX_UPLOAD_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/** Small allowance for multipart/form-data boundaries and field headers. */
const UPLOAD_MULTIPART_OVERHEAD_BYTES = 1024;

/**
 * A typed, mailbox-scoped handle for an uploaded outbound attachment. The client
 * keeps handles and submits them with send/compose/prepare requests; the server
 * verifies ownership and reads exact R2 bytes using the checksum before sending.
 */
export interface OutboundAttachmentHandle {
  /** Immutable mailbox-scoped R2 object key. */
  objectKey: string;
  filename: string;
  mimeType: string;
  /** Declared byte size; verified against exact R2 bytes at send time. */
  size: number;
  /** SHA-256 hex digest of the exact R2 bytes. */
  checksum: string;
  /** Outbound uploads are always regular attachments this phase. */
  disposition: "attachment";
}

/**
 * Deterministic, mailbox-scoped R2 object key for an outbound attachment. The
 * checksum bounds the key length and keeps duplicate content idempotent (the
 * same file always maps to the same object).
 */
export function outboundAttachmentObjectKey(
  mailboxId: string,
  checksum: string,
  index: number,
): string {
  return `mailboxes/${mailboxId}/outbound-attachments/${checksum}/${index}`;
}

/**
 * Parses and validates the exact outbound attachment object-key shape:
 * `mailboxes/<mailboxId>/outbound-attachments/<sha256>/<index>`.
 * Rejects any key that does not match this shape, including keys for other
 * object classes under `mailboxes/<mailboxId>/`.
 */
export function parseOutboundAttachmentObjectKey(
  objectKey: string,
): { mailboxId: string; checksum: string; index: number } | null {
  const match = objectKey.match(
    /^mailboxes\/([^/]+)\/outbound-attachments\/([a-f0-9]{64})\/(\d+)$/,
  );
  if (!match) return null;
  return {
    mailboxId: match[1]!,
    checksum: match[2]!,
    index: parseInt(match[3]!, 10),
  };
}

/** True when the object key is an exact outbound-attachment key for the named mailbox. */
export function isMailboxOwnedObjectKey(
  objectKey: string,
  mailboxId: string,
): boolean {
  const parsed = parseOutboundAttachmentObjectKey(objectKey);
  return parsed !== null && parsed.mailboxId === mailboxId;
}

/** Result of validating the outbound attachment count/budget. */
export interface AttachmentBudgetResult {
  ok: boolean;
  totalAttachmentBytes: number;
  totalBytes: number;
  reason?: string;
}

/** Result of a pre/post parse upload size check. */
export interface UploadSizeCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Pre-read gate: rejects requests whose `Content-Length` header exceeds the
 * per-file limit plus a small multipart overhead allowance. A missing or
 * malformed header is allowed through; the post-parse `file.size` gate is
 * authoritative.
 */
export function checkUploadContentLength(
  contentLengthHeader: string | null | undefined,
): UploadSizeCheck {
  if (!contentLengthHeader) return { ok: true };
  const length = parseInt(contentLengthHeader, 10);
  if (!Number.isFinite(length) || length < 0) return { ok: true };
  if (length > MAX_UPLOAD_ATTACHMENT_BYTES + UPLOAD_MULTIPART_OVERHEAD_BYTES) {
    return { ok: false, reason: "Upload too large" };
  }
  return { ok: true };
}

/**
 * Post-parse gate: rejects uploaded files larger than the per-file limit. This
 * is the authoritative size check and runs before `file.arrayBuffer()`.
 */
export function checkUploadFileSize(fileSize: number): UploadSizeCheck {
  if (fileSize > MAX_UPLOAD_ATTACHMENT_BYTES) {
    return { ok: false, reason: "Attachment exceeds 5 MiB" };
  }
  return { ok: true };
}

/** Returns the base64-encoded length of `rawSize` bytes (RFC 4648 padding). */
function base64EncodedLength(rawSize: number): number {
  return Math.ceil(rawSize / 3) * 4;
}

/**
 * Validates that the attachment count and total message/attachment size are
 * within conservative bounds before Email Service is called. `textBytes` and
 * `htmlBytes` are included in the total so the budget is enforced against the
 * whole outbound message.
 *
 * Attachment sizes are counted as their base64-encoded length because Email
 * Service receives attachments as base64 data; a raw binary count would accept
 * payloads that exceed the final message limit.
 */
export function checkAttachmentBudget(
  handles: OutboundAttachmentHandle[],
  textBytes: number,
  htmlBytes: number,
): AttachmentBudgetResult {
  if (handles.length > MAX_OUTBOUND_ATTACHMENTS) {
    return {
      ok: false,
      totalAttachmentBytes: 0,
      totalBytes: 0,
      reason: `Too many attachments (max ${MAX_OUTBOUND_ATTACHMENTS})`,
    };
  }
  const totalAttachmentBytes = handles.reduce(
    (sum, handle) => sum + (handle.size || 0),
    0,
  );
  const totalEncodedAttachmentBytes = handles.reduce(
    (sum, handle) => sum + base64EncodedLength(handle.size || 0),
    0,
  );
  const totalBytes = totalEncodedAttachmentBytes + textBytes + htmlBytes;
  if (totalBytes > MAX_OUTBOUND_TOTAL_BYTES) {
    return {
      ok: false,
      totalAttachmentBytes,
      totalBytes,
      reason: `Total message size exceeds ${MAX_OUTBOUND_TOTAL_BYTES} bytes`,
    };
  }
  return { ok: true, totalAttachmentBytes, totalBytes };
}

/**
 * Returns a stable copy of handles sorted by object key. Sorting before
 * serialization/hashing guarantees that the same set of attachments always
 * produces the same payload hash regardless of client ordering.
 */
export function sortAttachmentHandles(
  handles: OutboundAttachmentHandle[],
): OutboundAttachmentHandle[] {
  return [...handles].sort((a, b) => {
    if (a.objectKey < b.objectKey) return -1;
    if (a.objectKey > b.objectKey) return 1;
    return 0;
  });
}

/**
 * Normalizes a client-supplied attachment handle into the canonical shape,
 * rejecting malformed or unsafe values. Does NOT verify R2 ownership or
 * checksum here — that happens at send time inside the ThreadAgent.
 */
export function normalizeAttachmentHandle(
  value: unknown,
): OutboundAttachmentHandle | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.objectKey !== "string" || v.objectKey.length === 0) return null;
  if (typeof v.filename !== "string" || v.filename.length === 0) return null;
  if (typeof v.mimeType !== "string" || v.mimeType.length === 0) return null;
  if (typeof v.size !== "number" || !Number.isFinite(v.size) || v.size < 0) return null;
  if (typeof v.checksum !== "string" || !/^[a-f0-9]{64}$/i.test(v.checksum)) return null;
  return {
    objectKey: v.objectKey,
    filename: v.filename,
    mimeType: v.mimeType,
    size: Math.floor(v.size),
    checksum: v.checksum.toLowerCase(),
    disposition: "attachment" as const,
  };
}

/**
 * Writes outbound attachment bytes to an immutable, mailbox-scoped R2 key. A
 * duplicate upload (same checksum) is a successful no-op because the object key
 * is deterministic and `onlyIf: { etagDoesNotMatch: "*" }` prevents overwrite.
 */
export async function writeOutboundAttachment(
  bucket: R2Bucket,
  mailboxId: string,
  input: {
    bytes: Uint8Array;
    filename: string;
    mimeType: string;
  },
): Promise<OutboundAttachmentHandle> {
  const checksum = await sha256(input.bytes);
  const objectKey = outboundAttachmentObjectKey(mailboxId, checksum, 0);
  await bucket.put(objectKey, input.bytes, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: input.mimeType || "application/octet-stream" },
  });
  return {
    objectKey,
    filename: input.filename,
    mimeType: input.mimeType || "application/octet-stream",
    size: input.bytes.byteLength,
    checksum,
    disposition: "attachment",
  };
}

/**
 * Maps canonical outbound handles to the Cloudflare Email Service attachment
 * shape. `bytesByObjectKey` must contain the exact verified R2 bytes for every
 * handle. Filenames are sanitized before being passed to the Email Service.
 */
export function buildEmailServiceAttachments(
  handles: OutboundAttachmentHandle[],
  bytesByObjectKey: Map<string, Uint8Array>,
): {
  disposition: "attachment";
  filename: string;
  type: string;
  content: Uint8Array;
}[] {
  return handles.map((handle) => {
    const bytes = bytesByObjectKey.get(handle.objectKey);
    if (!bytes) throw new Error(`Attachment bytes missing for ${handle.objectKey}`);
    return {
      disposition: "attachment" as const,
      filename: sanitizeAttachmentFilename(handle.filename),
      type: handle.mimeType || "application/octet-stream",
      content: bytes,
    };
  });
}

/**
 * Verifies that the exact R2 bytes for a handle match the declared size and
 * SHA-256 checksum. Returns an error result rather than throwing so callers can
 * choose safe logging and concise browser-facing errors.
 */
export async function verifyOutboundAttachmentBytes(
  handle: OutboundAttachmentHandle,
  bytes: Uint8Array,
): Promise<{ ok: boolean; reason?: string }> {
  if (bytes.byteLength !== handle.size) {
    return { ok: false, reason: "Attachment size mismatch" };
  }
  const checksum = await sha256(bytes);
  if (checksum !== handle.checksum) {
    return { ok: false, reason: "Attachment checksum mismatch" };
  }
  return { ok: true };
}

/**
 * Sanitizes an attachment filename for Email Service and HTTP headers. Strips
 * control characters, path components, and bounds the length. Mirrors the
 * inbound sanitizer in `attachments.ts`; duplicated here so this module stays
 * free of non-pure imports.
 */
export function sanitizeAttachmentFilename(
  filename: string | null | undefined,
  fallback = "attachment",
): string {
  if (!filename) return fallback;
  const cleaned = filename
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/^.*[\\/]/, "")
    .slice(0, 255);
  return cleaned || fallback;
}
