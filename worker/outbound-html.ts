/**
 * Deterministic React Email rendering of app-controlled outbound reply HTML.
 * Kept free of any `agents`/`drizzle` import so the render + payload-hash
 * integration and legacy-payload compatibility can be unit-tested in a plain
 * Node environment.
 *
 * Role boundary (critical):
 * - React Email renders ONLY outbound HTML derived from the immutable approved
 *   payload. It is NEVER used to parse, sanitize, or render inbound email.
 * - postal-mime remains the inbound parser. Received HTML is sanitized
 *   server-side before rendering; React Email remains outbound-only.
 *
 * Idempotency/immutability contract:
 * - The rendered HTML is a deterministic function of the approved payload and is
 *   part of the payload BEFORE serialization/hashing, so it is covered by
 *   `payload_hash`. Identical payloads produce identical HTML; the same
 *   idempotency key with the same payload replays, and with a different payload
 *   is rejected.
 * - The template contains no timestamps, random ids, or other non-deterministic
 *   values.
 */
import { render, toPlainText } from "@react-email/render";
import { createElement } from "react";

import { ReplyEmail } from "./email/reply-email";

/**
 * Renders the outbound reply HTML for an approved payload. Deterministic and
 * pure (no side effects). The `text` is kept as the canonical alternative and is
 * also embedded in the HTML template so the two stay in sync.
 */
export async function renderReplyHtml(input: {
  subject: string;
  text: string;
  fromName: string;
}): Promise<string> {
  const element = createElement(ReplyEmail, {
    subject: input.subject,
    text: input.text,
    fromName: input.fromName,
  });
  return render(element);
}

/**
 * Derives a plain-text alternative from a rendered HTML body. Used to keep the
 * `text` part aligned with what recipients see; deterministic for the same HTML.
 */
export function replyHtmlToPlainText(html: string): string {
  return toPlainText(html);
}

/**
 * A serializable marker for the presence of HTML in a legacy payload snapshot.
 * New payloads include `html`; legacy snapshots (created before React Email)
 * lack it and must be resent text-only after verifying their raw hash.
 */
export type PayloadHtmlVersion = "none" | "present";

/**
 * True when a persisted payload snapshot predates React Email (no `html` field).
 * The caller verifies the raw snapshot hash BEFORE resending text-only; it never
 * re-renders or mutates the snapshot.
 */
export function payloadHasHtml(payload: { html?: string | null }): boolean {
  return typeof payload.html === "string" && payload.html.length > 0;
}
