/**
 * Server-side, versioned HTML sanitizer for inbound email bodies. Runs inside
 * the Worker (nodejs_compat) and is the ONLY place untrusted inbound HTML is
 * transformed before it can be rendered. React Email remains outbound-only.
 *
 * Policy is intentionally conservative: formatting, tables, and safe links only.
 * No images, style, scripts, forms, frames, objects, SVG/MathML, remote
 * resources, or non-http/https/mailto URLs. Link targets are forced to a new
 * browsing context with safe rel values.
 */

import sanitizeHtml from "sanitize-html";

/** Versioned policy identifier. Bumping this invalidates cached sanitizations. */
export const INBOUND_HTML_POLICY_VERSION = "v1";

/** Absolute input bound, in UTF-16 code units, to keep worst-case sanitization predictable. */
export const MAX_SANITIZE_INPUT_CHARS = 200_000;

/** Conservative allowlist of tags that cannot carry active content. */
const ALLOWED_INBOUND_TAGS = [
  // Block / line
  "p",
  "div",
  "span",
  "br",
  "hr",
  // Headings
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  // Text semantics
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "strike",
  "del",
  "ins",
  "sub",
  "sup",
  "small",
  "mark",
  "abbr",
  "time",
  "code",
  "pre",
  "kbd",
  "samp",
  "var",
  "dfn",
  "cite",
  "q",
  "blockquote",
  // Lists
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  // Tables
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "col",
  "colgroup",
  "caption",
  // Links (only safe attributes below)
  "a",
];

/** Attributes permitted per tag. No global attributes, no class/style. */
const ALLOWED_INBOUND_ATTRIBUTES: Record<string, string[]> = {
  // rel/target are forced by transformTags; allowing them here lets the
  // sanitizer keep the transformed values instead of stripping them.
  a: ["href", "title", "rel", "target"],
  abbr: ["title"],
  time: ["datetime"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan", "scope"],
};

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_INBOUND_TAGS,
  allowedAttributes: ALLOWED_INBOUND_ATTRIBUTES,
  allowProtocolRelative: false,
  allowedSchemes: ["http", "https", "mailto"],
  allowedSchemesByTag: { a: ["http", "https", "mailto"] },
  allowedSchemesAppliedToAttributes: ["href", "src", "poster", "xlink:href"],
  disallowedTagsMode: "discard",
  transformTags: {
    a: (_tagName, attribs) => {
      const safeAttribs: Record<string, string> = {};
      if (attribs.href) safeAttribs.href = attribs.href;
      if (attribs.title) safeAttribs.title = attribs.title;
      // Force safe link behavior even for already-allowed URLs.
      safeAttribs.rel = "noopener noreferrer nofollow";
      safeAttribs.target = "_blank";
      return { tagName: "a", attribs: safeAttribs };
    },
  },
};

/** Result of a sanitization attempt. Never includes raw input content. */
export interface InboundHtmlSanitizeResult {
  /** Null when sanitization failed or there was no usable HTML. */
  sanitized: string | null;
  policyVersion: string;
  sanitizedAt: number | null;
  /** Safe error category when sanitization fails; null on success. */
  errorCategory: string | null;
}

/**
 * Sanitizes untrusted inbound HTML with the versioned v1 policy. Returns the
 * cleaned HTML on success, or null + a safe error category on failure. Logs
 * only safe identifiers/categories, never the input content.
 */
export function sanitizeInboundHtml(
  html: string | null | undefined,
): InboundHtmlSanitizeResult {
  if (!html || html.trim().length === 0) {
    return {
      sanitized: null,
      policyVersion: INBOUND_HTML_POLICY_VERSION,
      sanitizedAt: null,
      errorCategory: null,
    };
  }

  const bounded = html.slice(0, MAX_SANITIZE_INPUT_CHARS);
  try {
    const sanitized = sanitizeHtml(bounded, SANITIZE_OPTIONS);
    // Treat whitespace-only output as unavailable so hostile-only HTML cleanly
    // falls back to plain text, while still caching the attempt.
    if (sanitized.trim().length === 0) {
      return {
        sanitized: null,
        policyVersion: INBOUND_HTML_POLICY_VERSION,
        sanitizedAt: Math.floor(Date.now() / 1000),
        errorCategory: null,
      };
    }
    return {
      sanitized,
      policyVersion: INBOUND_HTML_POLICY_VERSION,
      sanitizedAt: Math.floor(Date.now() / 1000),
      errorCategory: null,
    };
  } catch (error) {
    const category = error instanceof Error ? error.name : "sanitize_error";
    // Log only safe identifiers/categories; never the HTML body.
    console.error("Inbound HTML sanitization failed", {
      policyVersion: INBOUND_HTML_POLICY_VERSION,
      errorCategory: category,
      inputBytes: bounded.length,
    });
    return {
      sanitized: null,
      policyVersion: INBOUND_HTML_POLICY_VERSION,
      sanitizedAt: Math.floor(Date.now() / 1000),
      errorCategory: category,
    };
  }
}
