/**
 * App-controlled outbound reply template. Rendered deterministically by React
 * Email from the immutable approved send payload. It MUST NOT contain
 * timestamps, random ids, or any non-deterministic value: identical payloads
 * must produce byte-identical HTML so the payload hash is stable and the
 * idempotency contract holds.
 *
 * This component only ever renders app-owned, human-approved outbound content.
 * It is never used to render or sanitize inbound email.
 */

export interface ReplyEmailProps {
  subject: string;
  /** The plain-text alternative (also sent alongside the HTML). */
  text: string;
  fromName: string;
}

/**
 * Splits a plain-text body into paragraph blocks for display, preserving
 * whitespace-safety. Blank-line separated blocks become separate paragraphs.
 */
function paragraphs(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((block) => block.replace(/\r/g, "").trim())
    .filter(Boolean);
}

export function ReplyEmail({ subject, text, fromName }: ReplyEmailProps) {
  const blocks = paragraphs(text);
  return (
    <html lang="en">
      <head />
      <body style={bodyStyle}>
        <div style={previewStyle}>{blocks[0] ?? text}</div>
        <main style={containerStyle}>
          <h1 style={headingStyle}>{subject}</h1>
          <section>
            {blocks.map((block, index) => (
              <p key={index} style={textStyle}>
                {block}
              </p>
            ))}
          </section>
          <hr style={hrStyle} />
          <p style={signatureStyle}>{fromName}</p>
        </main>
      </body>
    </html>
  );
}

const previewStyle: React.CSSProperties = {
  display: "none",
  fontSize: "1px",
  lineHeight: "1px",
  maxHeight: 0,
  maxWidth: 0,
  opacity: 0,
  overflow: "hidden",
};

const bodyStyle: React.CSSProperties = {
  backgroundColor: "#ffffff",
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
  margin: 0,
  padding: 0,
};

const containerStyle: React.CSSProperties = {
  margin: "0 auto",
  maxWidth: "600px",
  padding: "24px",
};

const headingStyle: React.CSSProperties = {
  color: "#253a55",
  fontSize: "18px",
  fontWeight: 600,
  lineHeight: "1.3",
  margin: "0 0 16px",
};

const textStyle: React.CSSProperties = {
  color: "#3f403c",
  fontSize: "14px",
  lineHeight: "1.6",
  margin: "0 0 12px",
  whiteSpace: "pre-wrap",
};

const hrStyle: React.CSSProperties = {
  border: "0",
  borderTop: "1px solid #e5e2da",
  margin: "20px 0 12px",
};

const signatureStyle: React.CSSProperties = {
  color: "#898980",
  fontSize: "12px",
  margin: 0,
};
