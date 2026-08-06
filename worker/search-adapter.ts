/**
 * Thin adapter isolating the remote AI Search Items/Search calls behind a
 * narrow surface so the canonical ingest/send path and unit tests never depend
 * on the live service. AI Search is unavailable locally and may not be
 * provisioned in an account, so every helper here guards availability and the
 * ThreadAgent flush treats any upload failure as pending retry work rather than
 * failing the canonical commit.
 */

/** True when an AI Search namespace binding AND an instance id are configured. */
export function isSearchConfigured(env: Env): boolean {
  const namespace = (env as { AI_SEARCH?: unknown }).AI_SEARCH;
  if (!namespace) return false;
  return Boolean(env.AI_SEARCH_INSTANCE?.trim());
}

/**
 * Returns the configured AI Search instance, or null when the binding or
 * instance id is missing (unprovisioned). Never creates an instance silently;
 * provisioning is an explicit operator/dashboard step.
 */
export function getSearchInstance(env: Env): AiSearchInstance | null {
  if (!isSearchConfigured(env)) return null;
  return env.AI_SEARCH.get(env.AI_SEARCH_INSTANCE);
}

/**
 * Uploads (or re-indexes idempotently by the same item name) a normalized
 * search document. Throws on failure so the ThreadAgent flush can leave the
 * outbox row pending with a bounded retry timestamp. The content is a plain
 * string (the serialized SearchDocument).
 */
export async function uploadSearchDocument(
  env: Env,
  itemName: string,
  content: string,
): Promise<void> {
  const instance = getSearchInstance(env);
  if (!instance) throw new Error("AI Search is not configured");
  // Behaves as an upsert: an item with the same name is overwritten and
  // re-indexed, so a reindex of a newer content revision replaces the old one.
  await instance.items.uploadAndPoll(itemName, content);
}

/** A single raw full-body search chunk, with only the app-emitted item key. */
export interface FullBodyChunk {
  itemKey: string;
  text: string;
  score: number;
}

/**
 * Runs a full-body hybrid search against the configured AI Search instance and
 * returns the matching chunks. Throws on failure so the search endpoint can
 * degrade to metadata-only results with `fullBodyAvailable:false`.
 */
export async function searchFullBody(
  env: Env,
  query: string,
  limit: number,
): Promise<FullBodyChunk[]> {
  const instance = getSearchInstance(env);
  if (!instance) throw new Error("AI Search is not configured");
  const response = await instance.search({
    query,
    ai_search_options: { retrieval: { max_num_results: Math.max(1, Math.min(limit, 50)) } },
  });
  return (response.chunks ?? []).map((chunk) => ({
    itemKey: chunk.item?.key ?? "",
    text: chunk.text ?? "",
    score: chunk.score ?? 0,
  }));
}