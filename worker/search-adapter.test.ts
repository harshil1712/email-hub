import { describe, expect, it, vi } from "vitest";

import { getSearchInstance, isSearchConfigured } from "./search-adapter";

describe("optional AI Search configuration", () => {
  it("is disabled when the binding and instance variable are absent", () => {
    const env = {} as Env;
    expect(isSearchConfigured(env)).toBe(false);
    expect(getSearchInstance(env)).toBeNull();
  });

  it("is disabled when only one half of the configuration is present", () => {
    const namespace = { get: vi.fn() } as unknown as AiSearchNamespace;
    expect(isSearchConfigured({ AI_SEARCH: namespace } as unknown as Env)).toBe(false);
    expect(isSearchConfigured({ AI_SEARCH_INSTANCE: "email-hub-messages" } as unknown as Env)).toBe(false);
    expect(namespace.get).not.toHaveBeenCalled();
  });

  it("resolves the configured instance only when both values are present", () => {
    const instance = { search: vi.fn() } as unknown as AiSearchInstance;
    const get = vi.fn(() => instance);
    const env = {
      AI_SEARCH: { get } as unknown as AiSearchNamespace,
      AI_SEARCH_INSTANCE: " email-hub-messages ",
    } as unknown as Env;

    expect(isSearchConfigured(env)).toBe(true);
    expect(getSearchInstance(env)).toBe(instance);
    expect(get).toHaveBeenCalledWith("email-hub-messages");
  });
});
