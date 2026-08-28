/**
 * Thin adapter isolating the remote AI Search Items/Search calls behind a
 * narrow surface so the canonical ingest/send path and unit tests never depend
 * on the live service. AI Search is unavailable locally and may not be
 * provisioned in an account, so every helper here guards availability and the
 * ThreadAgent flush treats any upload failure as pending retry work rather than
 * failing the canonical commit.
 */

type OptionalAiSearchEnv = {
  AI_SEARCH?: AiSearchNamespace;
  AI_SEARCH_INSTANCE?: string;
};

function optionalSearchConfig(env: Env): {
  namespace: AiSearchNamespace | null;
  instanceName: string | null;
} {
  const optional = env as Env & OptionalAiSearchEnv;
  const instanceName = optional.AI_SEARCH_INSTANCE?.trim() || null;
  return {
    namespace: optional.AI_SEARCH ?? null,
    instanceName,
  };
}

/** True only when the optional binding AND an instance name are configured. */
export function isSearchConfigured(env: Env): boolean {
  const config = optionalSearchConfig(env);
  return config.namespace !== null && config.instanceName !== null;
}

/**
 * Returns the configured AI Search instance, or null when the binding or
 * instance id is missing (unprovisioned). Never creates an instance silently;
 * provisioning is an explicit operator/dashboard step.
 */
export function getSearchInstance(env: Env): AiSearchInstance | null {
  const config = optionalSearchConfig(env);
  if (!config.namespace || !config.instanceName) return null;
  return config.namespace.get(config.instanceName);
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