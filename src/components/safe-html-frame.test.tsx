import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { buildSafeHtmlDocument, SafeHtmlFrame } from "./safe-html-frame";

describe("buildSafeHtmlDocument", () => {
  it("wraps sanitized body HTML in a complete document", () => {
    const doc = buildSafeHtmlDocument("<p>Hello</p>");
    expect(doc).toContain("<!DOCTYPE html>");
    expect(doc).toContain("<html>");
    expect(doc).toContain("<head>");
    expect(doc).toContain('<meta charset="utf-8">');
    expect(doc).toContain("<body><p>Hello</p></body>");
  });

  it("includes a strict in-document CSP", () => {
    const doc = buildSafeHtmlDocument("");
    expect(doc).toContain("Content-Security-Policy");
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain("script-src 'none'");
    expect(doc).toContain("frame-src 'none'");
    expect(doc).toContain("object-src 'none'");
    expect(doc).toContain("form-action 'none'");
  });

  it("forces links to open in a new browsing context", () => {
    const doc = buildSafeHtmlDocument("");
    expect(doc).toContain('<base target="_blank">');
  });
});

describe("SafeHtmlFrame", () => {
  it("renders an iframe with popup sandbox, no-referrer, and srcDoc", () => {
    const html = renderToString(
      <SafeHtmlFrame html="<p>Safe</p>" title="Message HTML" className="safe-frame" />,
    );
    expect(html).toContain('class="safe-frame"');
    expect(html).toContain('title="Message HTML"');
    expect(html).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox"');
    // React serializes the DOM property as camelCase; the attribute is
    // case-insensitive and the behavior is the same.
    expect(html).toContain('referrerPolicy="no-referrer"');
    // React serializes the srcDoc DOM property as camelCase.
    expect(html).toContain("srcDoc=");
    expect(html).toContain("&lt;p&gt;Safe&lt;/p&gt;");
  });

  it("does not grant same-origin, scripts, forms, or top-navigation", () => {
    const html = renderToString(<SafeHtmlFrame html="<p>Safe</p>" title="Message HTML" />);
    expect(html).not.toContain("allow-same-origin");
    expect(html).not.toContain("allow-scripts");
    expect(html).not.toContain("allow-forms");
    expect(html).not.toContain("allow-top-navigation");
  });

  it("places the sanitized HTML inside a CSP-wrapped document in srcDoc", () => {
    const html = renderToString(
      <SafeHtmlFrame html="<p>Safe</p>" title="Message HTML" />,
    );
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("default-src &#x27;none&#x27;");
  });
});
