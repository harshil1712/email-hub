// Mirror production compatibility flags for packages that inspect them at import time.
(globalThis as typeof globalThis & {
  Cloudflare?: { compatibilityFlags?: Record<string, boolean> };
}).Cloudflare = {
  compatibilityFlags: { global_fetch_strictly_public: true },
};
