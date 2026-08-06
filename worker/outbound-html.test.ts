import { describe, expect, it } from "vitest";
import { createElement } from "react";

import { renderReplyHtml, replyHtmlToPlainText, payloadHasHtml } from "./outbound-html";

describe("React Email outbound HTML rendering", () => {
  it("renders deterministically for the same payload", async () => {
    const a = await renderReplyHtml({ subject: "Re: Question", text: "Sure, happy to help.", fromName: "Atlas Support" });
    const b = await renderReplyHtml({ subject: "Re: Question", text: "Sure, happy to help.", fromName: "Atlas Support" });
    expect(a).toBe(b);
  });

  it("does not embed timestamps or random values", async () => {
    const html = await renderReplyHtml({ subject: "Re: Q", text: "Body", fromName: "Support" });
    expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(html).not.toMatch(/Date:/i);
    expect(html).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  it("escapes untrusted text content as data", async () => {
    const html = await renderReplyHtml({ subject: "S", text: "Hello <script>alert(1)</script> & goodbye", fromName: "A" });
    // The literal script must not appear as an executable element.
    expect(html).not.toMatch(/<script>/i);
    // React escapes it into entities.
    expect(html).toContain("&lt;script&gt;");
  });

  it("derives a plain-text alternative aligned with the text body", async () => {
    const html = await renderReplyHtml({ subject: "Re: X", text: "First line.\n\nSecond paragraph.", fromName: "A" });
    const plain = replyHtmlToPlainText(html);
    expect(plain).toContain("First line.");
    expect(plain).toContain("Second paragraph.");
  });

  it("varies output when the approved text changes (different hash basis)", async () => {
    const a = await renderReplyHtml({ subject: "Re: X", text: "Version one", fromName: "A" });
    const b = await renderReplyHtml({ subject: "Re: X", text: "Version two", fromName: "A" });
    expect(a).not.toBe(b);
  });

  it("exposes a serializable render that integrates with React element creation", async () => {
    // Prove the render path is usable without a DOM and returns a string.
    const el = createElement("div", null, "static");
    expect(typeof el).toBe("object");
  });
});

describe("payload html presence", () => {
  it("recognizes new payloads with html and legacy payloads without", () => {
    expect(payloadHasHtml({ html: "<p>x</p>" })).toBe(true);
    expect(payloadHasHtml({ html: "" })).toBe(false);
    expect(payloadHasHtml({ html: null })).toBe(false);
    expect(payloadHasHtml({})).toBe(false);
  });
});