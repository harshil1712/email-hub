import { describe, expect, it } from "vitest";

import {
  INBOUND_HTML_POLICY_VERSION,
  MAX_SANITIZE_INPUT_CHARS,
  sanitizeInboundHtml,
} from "./html-sanitizer";

describe("sanitizeInboundHtml v1 policy", () => {
  it("returns null for empty, null, or whitespace input", () => {
    expect(sanitizeInboundHtml(null).sanitized).toBeNull();
    expect(sanitizeInboundHtml(undefined).sanitized).toBeNull();
    expect(sanitizeInboundHtml("   ").sanitized).toBeNull();
    expect(sanitizeInboundHtml("").sanitized).toBeNull();
  });

  it("keeps safe formatting tags and removes scripts", () => {
    const input = `<p>Hello <strong>world</strong> <script>alert('xss')</script></p>`;
    const result = sanitizeInboundHtml(input);
    expect(result.errorCategory).toBeNull();
    expect(result.policyVersion).toBe(INBOUND_HTML_POLICY_VERSION);
    expect(result.sanitizedAt).toBeGreaterThan(0);
    expect(result.sanitized).toContain("<p>Hello <strong>world</strong> </p>");
    expect(result.sanitized).not.toContain("<script>");
    expect(result.sanitized).not.toContain("alert");
  });

  it("removes event handlers and inline handlers", () => {
    const input = `<p><span onmouseover="alert(1)" onclick="evil()">hover</span></p>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).not.toContain("onmouseover");
    expect(result.sanitized).not.toContain("onclick");
    expect(result.sanitized).not.toContain("evil");
    expect(result.sanitized).toContain(">hover<");
  });

  it("strips style tags and style attributes", () => {
    const input = `<style>body{background:url('//evil.com/x.png')}</style><p style="color:red; background-image: url(javascript:alert(1))">text</p>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).not.toContain("<style>");
    expect(result.sanitized).not.toContain("style=");
    expect(result.sanitized).not.toContain("javascript:");
    expect(result.sanitized).toContain(">text<");
  });

  it("removes images and remote resources", () => {
    const input = `<img src="https://evil.com/tracker.png" onerror="alert(1)"><p>text</p>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).not.toContain("<img");
    expect(result.sanitized).not.toContain("tracker");
    expect(result.sanitized).toContain("<p>text</p>");
  });

  it("removes SVG and MathML", () => {
    const input = `<svg onload="alert(1)"><circle r="10"/></svg><math><mi>x</mi></math><p>ok</p>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).not.toContain("<svg");
    expect(result.sanitized).not.toContain("<circle");
    expect(result.sanitized).not.toContain("<math");
    expect(result.sanitized).toContain("<p>ok</p>");
  });

  it("removes forms and input elements", () => {
    const input = `<form action="https://phish.example.com"><input type="password" name="pw"><button>Submit</button></form>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).not.toContain("<form");
    expect(result.sanitized).not.toContain("<input");
    expect(result.sanitized).not.toContain("<button");
    expect(result.sanitized).not.toContain("password");
  });

  it("removes frames and objects", () => {
    const input = `<iframe src="https://evil.com"></iframe><object data="https://evil.com/x.swf"></object><embed src="x.swf"><p>ok</p>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).not.toContain("<iframe");
    expect(result.sanitized).not.toContain("<object");
    expect(result.sanitized).not.toContain("<embed");
    expect(result.sanitized).toContain("<p>ok</p>");
  });

  it("forces safe link rel and target and drops unsafe schemes", () => {
    const input = `<a href="https://example.com" target="_top" rel="friend">good</a><a href="javascript:alert(1)">bad</a><a href="data:text/html,<script>alert(1)</script>">data</a><a href="//evil.com">relative</a>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).toContain('rel="noopener noreferrer nofollow"');
    expect(result.sanitized).toContain('target="_blank"');
    expect(result.sanitized).toContain('href="https://example.com"');
    expect(result.sanitized).not.toContain("javascript:");
    expect(result.sanitized).not.toContain("data:text/html");
    expect(result.sanitized).not.toContain("//evil.com");
  });

  it("preserves mailto links and safe attributes", () => {
    const input = `<a href="mailto:help@example.com" title="Email us">contact</a>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).toContain('href="mailto:help@example.com"');
    expect(result.sanitized).toContain('title="Email us"');
    expect(result.sanitized).toContain('rel="noopener noreferrer nofollow"');
  });

  it("preserves tables and allowed table attributes", () => {
    const input = `<table><caption>x</caption><thead><tr><th scope="col">a</th></tr></thead><tbody><tr><td colspan="2" rowspan="3" class="evil">b</td></tr></tbody></table>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).toContain("<table>");
    expect(result.sanitized).toContain('scope="col"');
    expect(result.sanitized).toContain('colspan="2"');
    expect(result.sanitized).toContain('rowspan="3"');
    expect(result.sanitized).not.toContain('class="evil"');
  });

  it("handles malformed / unclosed markup without emitting scripts", () => {
    const input = `<p><a href="https://example.com">link</a><script>alert(1)`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).not.toContain("<script>");
    expect(result.sanitized).toContain("<a");
  });

  it("strips class attributes everywhere", () => {
    const input = `<p class="intro"><span class="highlight">x</span></p>`;
    const result = sanitizeInboundHtml(input);
    expect(result.sanitized).not.toContain("class=");
    expect(result.sanitized).toContain("<p><span>x</span></p>");
  });

  it("bounds input to MAX_SANITIZE_INPUT_CHARS without crashing", () => {
    const huge = "<p>" + "x".repeat(300_000) + "</p>";
    const result = sanitizeInboundHtml(huge);
    expect(result.errorCategory).toBeNull();
    expect(result.sanitized!.length).toBeLessThanOrEqual(300_000);
  });

  it("handles multi-byte input at the boundary without crashing", () => {
    const huge = "😀".repeat(300_000);
    const result = sanitizeInboundHtml(huge);
    expect(result.errorCategory).toBeNull();
    expect(result.sanitized!.length).toBeLessThanOrEqual(300_000);
  });

  it("handles a truncated malformed tag at the input boundary", () => {
    const base = "a".repeat(MAX_SANITIZE_INPUT_CHARS - 8);
    const result = sanitizeInboundHtml(`${base}<script`);
    expect(result.errorCategory).toBeNull();
    expect(result.sanitized).not.toContain("<script");
  });

  it("records a policy version and timestamp on success", () => {
    const result = sanitizeInboundHtml("<p>ok</p>");
    expect(result.policyVersion).toBe("v1");
    expect(result.sanitizedAt).toBeTypeOf("number");
    expect(result.sanitizedAt).toBeGreaterThan(1_700_000_000);
  });

  it("treats whitespace-only sanitized output as unavailable", () => {
    const result = sanitizeInboundHtml("   <script>alert(1)</script>   ");
    expect(result.errorCategory).toBeNull();
    expect(result.sanitized).toBeNull();
    expect(result.policyVersion).toBe(INBOUND_HTML_POLICY_VERSION);
    expect(result.sanitizedAt).toBeTypeOf("number");
  });
});
