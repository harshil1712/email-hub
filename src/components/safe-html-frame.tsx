import { useMemo } from "react";

/**
 * A sandboxed iframe wrapper for server-sanitized inbound HTML. The document
 * carries a strict in-document CSP, links are forced to a new context by the
 * sanitizer + `<base target="_blank">`, and the iframe itself has no
 * same-origin/scripts/forms/top-navigation access but allows deliberate clicked
 * popups to escape the sandbox. It sends no referrer.
 */
export interface SafeHtmlFrameProps {
  /** Server-sanitized HTML body fragment (do not pass raw inbound HTML). */
  html: string;
  /** Accessible title describing the frame contents. */
  title: string;
  /** Optional className for the iframe element. */
  className?: string;
}

/**
 * Builds a complete, self-contained HTML document around a sanitized body
 * fragment. The CSP is intentionally restrictive: no scripts, styles, frames,
 * objects, forms, or remote resources are allowed inside the document.
 */
export function buildSafeHtmlDocument(bodyHtml: string): string {
  const csp = [
    "default-src 'none'",
    "style-src 'none'",
    "script-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<base target="_blank">
</head>
<body>${bodyHtml}</body>
</html>`;
}

export function SafeHtmlFrame({ html, title, className }: SafeHtmlFrameProps) {
  const srcDoc = useMemo(() => buildSafeHtmlDocument(html), [html]);

  return (
    <iframe
      className={className}
      title={title}
      srcDoc={srcDoc}
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      loading="lazy"
    />
  );
}
