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
