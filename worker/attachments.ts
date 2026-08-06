/**
 * Pure helpers for inbound attachment extraction, download/preview headers, and
 * attachment filename safety. Kept free of any `agents` or `drizzle` import so
 * the deterministic limit decisions and header building can be unit-tested in a
 * plain Node environment.
 *
 * Safety model (see ARCHITECTURE.md section 14):
 * - Raw inbound MIME is preserved before attachment extraction; attachment
 *   bytes live in R2, never in ThreadAgent SQLite.
 * - Extraction is bounded by deterministic per-message count, per-file, and
 *   total-byte limits. When bytes are omitted (over a limit or non-binary), the
 *   attachment metadata is still retained with a safe `extraction_error`
 *   category so the UI can show an "unavailable" state.
 * - Downloads always pass through an authenticated, thread/mailbox-authorized
 *   Worker endpoint that returns an R2 pointer only after the ThreadAgent
 *   verifies the attachment belongs to the thread. Filenames are sanitized and
 *   responses carry nosniff/CSP. Inline preview is allowed only for an explicit
 *   conservative allowlist (PNG/JPEG/GIF/WebP/PDF); everything else downloads
 *   as `application/octet-stream`.
 */

/** Max inbound attachments retained per message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 20;

/** Max bytes for a single inbound attachment. */
export const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;

/** Max total inbound attachment bytes per message. */
export const MAX_ATTACHMENT_TOTAL_BYTES = 24 * 1024 * 1024;

/**
 * Stable, non-secret extraction-error categories stored in `attachments.extraction_error`.
 * The category is safe to expose; it never carries content.
 */
export type AttachmentExtractionError =
  | "too_large" // single file exceeded MAX_ATTACHMENT_BYTES
  | "count_exceeded" // message had more than MAX_ATTACHMENTS_PER_MESSAGE
  | "total_exceeded" // cumulative bytes exceeded MAX_ATTACHMENT_TOTAL_BYTES
  | "non_binary"; // PostalMime body was a string; bytes not storable

/** A single inbound attachment decision produced by the extraction planner. */
export interface AttachmentExtractionPlan {
  index: number;
  /** The index used in the deterministic R2 object key (stable across retries). */
  objectKeyIndex: number;
  filename: string | null;
  mimeType: string;
  size: number | null;
  contentId: string | null;
  disposition: "attachment" | "inline" | null;
  content: Uint8Array | null;
  /** SHA-256 hex digest, present only when bytes are stored. */
  checksum: string | null;
  /** Non-null when bytes were omitted for a safe reason. */
  extractionError: AttachmentExtractionError | null;
}

/**
 * Plans inbound attachment extraction deterministically so a retry of the same
 * message always produces the same outcome. Applies per-message count, per-file,
 * and total-byte limits and records a safe `extractionError` category when bytes
 * are omitted.
 *
 * `computeChecksum` is an async provider of the SHA-256 hex digest for storable
 * bytes (the Agent calls it with `sha256`), keeping this module free of crypto
 * bindings while still producing a real checksum per stored file.
 *
 * The `objectKeyIndex` is derived from the original attachment position and is
 * stable across retries, so a dropped earlier attachment never renames a later
 * one and the deterministic R2 key for a kept file is always the same.
 */
export async function planAttachmentExtraction(
  attachments: {
    filename: string | null;
    mimeType: string;
    size: number | null;
    contentId: string | null;
    disposition: "attachment" | "inline" | null;
    content: Uint8Array | null;
  }[],
  options: {
    maxPerMessage?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    computeChecksum?: (bytes: Uint8Array) => Promise<string>;
  } = {},
): Promise<AttachmentExtractionPlan[]> {
  const maxPerMessage = options.maxPerMessage ?? MAX_ATTACHMENTS_PER_MESSAGE;
  const maxFileBytes = options.maxFileBytes ?? MAX_ATTACHMENT_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_ATTACHMENT_TOTAL_BYTES;
  const computeChecksum = options.computeChecksum;

  const plans: AttachmentExtractionPlan[] = [];
  let runningTotal = 0;
  let objectKeyCounter = 0;

  for (let index = 0; index < attachments.length; index++) {
    const attachment = attachments[index];
    const objectKeyIndex = objectKeyCounter++;

    const metadata = {
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      size: attachment.size,
      contentId: attachment.contentId,
      disposition: attachment.disposition,
    };

    // Count limit: keep metadata but drop bytes.
    if (index >= maxPerMessage) {
      plans.push({ index, objectKeyIndex, ...metadata, content: null, checksum: null, extractionError: "count_exceeded" });
      continue;
    }

    const bytes = attachment.content;
    const size = bytes?.byteLength ?? attachment.size ?? null;

    // Non-binary body: no storable bytes, so no object and no checksum.
    if (!bytes) {
      plans.push({ index, objectKeyIndex, ...metadata, size, content: null, checksum: null, extractionError: "non_binary" });
      continue;
    }

    // Per-file byte limit.
    if (size !== null && size > maxFileBytes) {
      plans.push({ index, objectKeyIndex, ...metadata, size, content: null, checksum: null, extractionError: "too_large" });
      continue;
    }

    // Cumulative total-byte limit (checked before adding this file).
    if (size !== null && runningTotal + size > maxTotalBytes) {
      plans.push({ index, objectKeyIndex, ...metadata, size, content: null, checksum: null, extractionError: "total_exceeded" });
      continue;
    }

    runningTotal += size ?? 0;
    plans.push({
      index,
      objectKeyIndex,
      ...metadata,
      size,
      content: bytes,
      checksum: computeChecksum ? await computeChecksum(bytes) : null,
      extractionError: null,
    });
  }

  return plans;
}

export type AttachmentMediaKind =
  | "image"
  | "pdf"
  | "text"
  | "archive"
  | "script"
  | "html"
  | "unknown";

/** Classifies a MIME type for safe serving decisions. */
export function classifyMediaType(mimeType: string): AttachmentMediaKind {
  const normalized = (mimeType || "").toLowerCase().trim();
  if (normalized === "application/pdf" || normalized === "application/x-pdf") return "pdf";
  if (normalized.startsWith("image/")) return "image";
  if (
    normalized === "text/plain" ||
    normalized === "text/csv" ||
    normalized === "text/markdown" ||
    normalized === "application/json" ||
    normalized === "application/xml" ||
    normalized === "text/xml"
  ) {
    return "text";
  }
  if (
    normalized.includes("zip") ||
    normalized.includes("compressed") ||
    normalized.includes("tar") ||
    normalized.includes("gzip") ||
    normalized === "application/x-7z-compressed" ||
    normalized === "application/x-rar-compressed"
  ) {
    return "archive";
  }
  if (
    normalized.includes("javascript") ||
    normalized.includes("ecmascript") ||
    normalized === "text/x-sh" ||
    normalized === "application/x-sh" ||
    normalized === "application/x-msdownload" ||
    normalized === "application/x-httpd-php" ||
    normalized === "application/x-perl" ||
    normalized === "application/x-python-code"
  ) {
    return "script";
  }
  if (normalized === "text/html" || normalized === "application/xhtml+xml") return "html";
  return "unknown";
}

/**
 * The explicit conservative allowlist of MIME types that may be previewed inline.
 * Only these types may use `Content-Disposition: inline`. SVG is deliberately
 * excluded (it can carry scripts). Everything else downloads as octet-stream.
 */
export function isInlinePreviewSafe(mimeType: string): boolean {
  const normalized = (mimeType || "").toLowerCase().trim();
  const kind = classifyMediaType(mimeType);
  if (kind === "image") {
    return ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(normalized);
  }
  return kind === "pdf";
}

/**
 * Sanitizes an attachment filename for use in `Content-Disposition`. Strips
 * control characters (CR/LF/NUL), surrounding whitespace, and path components,
 * bounds the length, and falls back to a safe name. This prevents header
 * injection and path traversal.
 */
export function sanitizeAttachmentFilename(filename: string | null | undefined, fallback = "attachment"): string {
  if (!filename) return fallback;
  const cleaned = filename
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/^.*[\\/]/, "")
    .slice(0, 255);
  return cleaned || fallback;
}

/** RFC 5987-style encoded filename parameter for `Content-Disposition`. */
export function encodeRfc5987Filename(filename: string): string {
  return encodeURIComponent(filename).replace(/['()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The effective serving headers for an attachment response. */
export type AttachmentResponseHeaders = Record<string, string>;

/**
 * Builds the response headers for a download/preview. Active or unknown content
 * is forced to `application/octet-stream` with `attachment` disposition; only
 * the conservative inline allowlist may be served inline with its real MIME.
 * Always adds nosniff + CSP and a safe, RFC 5987 filename parameter.
 */
export function buildAttachmentResponseHeaders(input: {
  mimeType: string;
  filename: string | null;
  disposition?: "inline" | "attachment";
}): AttachmentResponseHeaders {
  const safeInline = isInlinePreviewSafe(input.mimeType);
  const disposition = input.disposition === "inline" && safeInline ? "inline" : "attachment";
  const contentType = safeInline ? input.mimeType : "application/octet-stream";
  const safeName = sanitizeAttachmentFilename(input.filename);
  const fallback = sanitizeAttachmentFilename(input.filename, "attachment");
  const asciiName = (safeName || fallback).replace(/"/g, "");
  return {
    "content-type": contentType,
    "content-disposition": `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeRfc5987Filename(safeName)}`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "cache-control": "private, max-age=0",
  };
}