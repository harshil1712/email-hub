export const MAX_RAW_EMAIL_BYTES = 25 * 1024 * 1024;

export function normalizeSubject(subject: string): string {
  return subject.replace(/^(?:(?:re|fwd):\s*)+/i, "").trim() || "No subject";
}

export function cleanPreview(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 180);
}

export async function sha256(value: Uint8Array): Promise<string> {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Normalizes an email address to a canonical comparison form. Display names and
 * surrounding whitespace are stripped by the caller before this is used; this
 * helper handles case and surrounding whitespace only.
 */
export function normalizeMailboxAddress(address: string): string {
  return address.trim().toLowerCase();
}

/**
 * Authorizes a direct (signed) reply sender against a thread's immutable
 * participant for the current single-participant model. A valid signed routing
 * signature only proves the routing metadata was issued by this application; it
 * does NOT authorize a different sender. The normalized sender must equal the
 * normalized participant address, otherwise the sender is not authorized.
 */
export function isAuthorizedThreadSender(
  participantAddress: string,
  senderAddress: string,
): boolean {
  return normalizeMailboxAddress(participantAddress) === normalizeMailboxAddress(senderAddress);
}

/**
 * True when a normalized inbound sender matches a D1 thread's single current
 * participant address. Used by the mailbox ingress Agent to decide whether an
 * unsigned RFC reference (In-Reply-To / References) that resolves an existing
 * thread is trustworthy enough to append to that thread. The reference is an
 * untrusted hint only: a sender that no longer matches the thread's immutable
 * participant is treated as a new conversation, never an append. This is a
 * distinct, weaker check than `isAuthorizedThreadSender` (which authorizes a
 * signed direct-route reply); this only gates an unsigned reference match.
 */
export function normalizedSenderMatchesThreadParticipant(
  normalizedSender: string,
  participantAddress: string,
): boolean {
  return normalizeMailboxAddress(normalizedSender) === normalizeMailboxAddress(participantAddress);
}

/**
 * Derives a mailbox id from an envelope/recipient address. Email infrastructure
 * frequently lowercases and strips display names, so this is intentionally
 * tolerant: it takes the local-part before the first `@`.
 */
export function mailboxIdFromAddress(address: string): string {
  const normalized = normalizeMailboxAddress(address);
  const at = normalized.indexOf("@");
  return at >= 0 ? normalized.slice(0, at) : normalized;
}

/**
 * Deterministic, mailbox-scoped routing key for a raw RFC reference value
 * (a `Message-ID`, `In-Reply-To`, or `References` element). The value is
 * trimmed and lowercased so the same logical reference resolves consistently.
 * RFC references remain untrusted hints; the mailbox scope on the row is what
 * makes them safe to query.
 */
export function routingKey(referenceValue: string): string {
  return referenceValue.trim().toLowerCase();
}

/**
 * Splits a raw `References` header into its ordered elements. References are
 * normally whitespace-separated. The value is untrusted; no validation is
 * performed beyond splitting on whitespace.
 */
export function splitReferencesHeader(value: string | null | undefined): string[] {
  if (!value) return [];
  return value.trim().split(/\s+/).filter(Boolean);
}

/**
 * Resolves the ordered routing precedence for a message: `In-Reply-To` first,
 * then `References` newest-to-oldest. Values are deduplicated so a value that
 * appears in both lists is only queried once. All values are normalized to
 * routing keys. Returns an ordered array of candidate routing keys to look up,
 * scoped to the current mailbox.
 */
export function orderedReferenceCandidates(
  inReplyTo: string | null | undefined,
  references: string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  if (inReplyTo) {
    const key = routingKey(inReplyTo);
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  for (let i = references.length - 1; i >= 0; i--) {
    const key = routingKey(references[i]);
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/**
 * Deterministic, mailbox-scoped dedupe key for an inbound message. When a
 * usable RFC `Message-ID` is present it wins; otherwise the raw bytes are
 * hashed so a message without an ID still deduplicates across retries.
 */
export async function buildDedupeKey(
  mailboxId: string,
  providerMessageId: string | null | undefined,
  raw: Uint8Array,
): Promise<string> {
  const pid = providerMessageId?.trim();
  if (pid) return `message-id:${mailboxId}:${routingKey(pid)}`;
  return `sha256:${mailboxId}:${await sha256(raw)}`;
}

/**
 * Deterministic R2 object key derived from a mailbox and a dedupe key. Retries
 * of the same message always address the same object, so raw MIME is preserved
 * before parsing and never duplicated. The hash bounds the key length.
 */
export async function r2RawObjectKey(mailboxId: string, dedupe: string): Promise<string> {
  const hash = await sha256(new TextEncoder().encode(`${mailboxId}:${dedupe}`));
  return `mailboxes/${mailboxId}/raw/${hash}.eml`;
}

export interface RecipientInput {
  type: "to" | "cc" | "bcc";
  normalizedAddress: string;
  displayName: string | null;
}

/**
 * Deduplicates normalized recipients by (type, normalizedAddress). The first
 * occurrence of a given recipient is kept so a unique index conflict can never
 * fail a message.
 */
export function dedupeRecipients(recipients: RecipientInput[]): RecipientInput[] {
  const seen = new Set<string>();
  const out: RecipientInput[] = [];
  for (const recipient of recipients) {
    const key = `${recipient.type}:${recipient.normalizedAddress}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(recipient);
  }
  return out;
}

/**
 * Converts a PostalMime attachment body to bytes for R2 storage. Only binary
 * bodies (ArrayBuffer/Uint8Array) are storable; a string body is treated as
 * absent so metadata never points at a nonexistent object.
 */
export function toAttachmentBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array | null {
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  return null;
}

/**
 * Resolves the canonical occurredAt for a message from a parsed `Date` header
 * when it is present and sane; otherwise falls back to the receipt time. The
 * value is bounded to reject absurd future timestamps.
 */
export function resolveOccurredAt(dateHeader: string | undefined, fallback: Date): number {
  if (dateHeader) {
    const parsed = Date.parse(dateHeader);
    if (!Number.isNaN(parsed)) {
      const ms = new Date(parsed).getTime();
      const nowMs = fallback.getTime();
      // Allow small clock skew into the future but reject absurd dates.
      if (ms <= nowMs + 24 * 60 * 60 * 1000) {
        return Math.floor(ms / 1000);
      }
    }
  }
  return Math.floor(fallback.getTime() / 1000);
}