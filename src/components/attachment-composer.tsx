import { Button } from "@cloudflare/kumo";
import { PaperclipIcon, XIcon } from "@phosphor-icons/react";
import { useRef, type ChangeEvent } from "react";

import type { AttachmentHandle } from "../lib/api";

/** Mirrors the server-side conservative limits; enforced client-side as UX only. */
export const MAX_OUTBOUND_ATTACHMENTS = 32;

/** Mirrors the server-side per-file upload limit; enforced client-side as UX only. */
export const MAX_UPLOAD_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/** Mirrors the server-side total message/attachment budget; enforced client-side as UX only. */
export const MAX_OUTBOUND_TOTAL_BYTES = 5 * 1024 * 1024;

export interface PendingAttachment {
  clientId: string;
  file: File;
  handle: AttachmentHandle | null;
  status: "pending" | "uploading" | "done" | "error";
  error: string | null;
  /** Caller-defined mailbox/thread context used to discard stale uploads. */
  context?: string;
}

export interface AttachmentSelectionResult {
  accepted: File[];
  rejected: Array<{ file: File; reason: string }>;
}

export interface AttachmentComposerProps {
  attachments: PendingAttachment[];
  disabled?: boolean;
  onSelect: (files: FileList | null) => void;
  onRemove: (clientId: string) => void;
  id: string;
  label?: string;
}

/** True when an attachment has finished uploading with a usable handle. */
export function isDoneAttachment(
  attachment: PendingAttachment,
): attachment is PendingAttachment & { status: "done"; handle: AttachmentHandle } {
  return attachment.status === "done" && attachment.handle !== null;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Applies the conservative client-side limits to a batch of selected files.
 * The server remains authoritative; this only produces friendlier UX feedback.
 * Accepts as many files as fit under the per-file, total-bytes, and count caps,
 * preserving selection order and rejecting the rest with human-readable reasons.
 */
export function selectAttachmentsForUpload(
  files: File[],
  currentCount: number,
  currentTotalBytes: number,
): AttachmentSelectionResult {
  const accepted: File[] = [];
  const rejected: Array<{ file: File; reason: string }> = [];
  let runningCount = currentCount;
  let runningTotal = currentTotalBytes;
  for (const file of files) {
    if (file.size > MAX_UPLOAD_ATTACHMENT_BYTES) {
      rejected.push({ file, reason: "Exceeds 5 MiB limit" });
      continue;
    }
    if (runningCount >= MAX_OUTBOUND_ATTACHMENTS) {
      rejected.push({ file, reason: `Maximum ${MAX_OUTBOUND_ATTACHMENTS} attachments` });
      continue;
    }
    if (runningTotal + file.size > MAX_OUTBOUND_TOTAL_BYTES) {
      rejected.push({ file, reason: "Total attachments exceed 5 MiB" });
      continue;
    }
    accepted.push(file);
    runningCount++;
    runningTotal += file.size;
  }
  return { accepted, rejected };
}

/** Sums the declared byte sizes of a list of pending/done attachments. */
export function attachmentTotalBytes(attachments: PendingAttachment[]): number {
  return attachments.reduce((sum, attachment) => sum + (attachment.handle?.size ?? attachment.file.size), 0);
}

/**
 * A small attachment chooser + upload-status list. The actual upload calls
 * live in the parent so each composer (reply vs. compose) can target its own
 * thread/mailbox endpoint.
 */
export function AttachmentComposer({
  attachments,
  disabled,
  onSelect,
  onRemove,
  id,
  label = "Attach files",
}: AttachmentComposerProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = `${id}-file-input`;
  const hasPending = attachments.some((a) => a.status === "pending" || a.status === "uploading");

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    onSelect(event.target.files);
    // Reset the input so the same file can be selected again.
    event.target.value = "";
  }

  return (
    <div className="attachment-composer">
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        multiple
        className="attachment-upload-input"
        aria-label={label}
        onChange={handleChange}
        disabled={disabled || hasPending}
      />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="attachment-attach-button"
        disabled={disabled || hasPending}
        onClick={() => inputRef.current?.click()}
        aria-label={label}
      >
        <PaperclipIcon size={14} weight="bold" aria-hidden="true" />
        <span>Attach</span>
      </Button>
      {attachments.length > 0 && (
        <ul className="attachment-upload-list" aria-label="Selected attachments">
          {attachments.map((attachment) => {
            const size = attachment.handle?.size ?? attachment.file.size;
            const stateText =
              attachment.status === "pending" || attachment.status === "uploading"
                ? "Uploading…"
                : attachment.status === "error"
                  ? attachment.error || "Upload failed"
                  : formatBytes(size);
            return (
              <li
                key={attachment.clientId}
                className={`attachment-upload-chip ${attachment.status}`}
              >
                <PaperclipIcon size={13} weight="bold" aria-hidden="true" />
                <span className="attachment-upload-name" title={attachment.file.name}>
                  {attachment.file.name}
                </span>
                <span
                  className={`attachment-upload-state ${attachment.status === "error" ? "error" : ""}`}
                  title={stateText}
                >
                  {stateText}
                </span>
                <button
                  type="button"
                  className="attachment-upload-remove"
                  onClick={() => onRemove(attachment.clientId)}
                  disabled={disabled || attachment.status === "uploading"}
                  aria-label={`Remove ${attachment.file.name}`}
                >
                  <XIcon size={13} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
