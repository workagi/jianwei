import { describe, expect, it } from "vitest";
import { SOURCE_PROVIDER_ROUTES } from "@/sources/ids";
import { resolveSourceProviderId, SOURCE_PROVIDER_DESCRIPTORS } from "@/sources/registry";

describe("worker provider buckets", () => {
  it("routes default and explicit configurations through the same concurrency limit", () => {
    expect(resolveSourceProviderId("x", {})).toBe(resolveSourceProviderId("x", { provider: "x_official" }));
    expect(resolveSourceProviderId("web_search", {})).toBe(resolveSourceProviderId("web_search", { provider: "brave" }));
    expect(resolveSourceProviderId("wechat", {})).toBe(resolveSourceProviderId("wechat", { provider: "werss" }));
    expect(resolveSourceProviderId("wechat", { kind: "keyword_rule", provider: "zlzchat" })).toBe("wechat_keyword");
  });

  it("keeps every registered provider reachable before its platform fallback", () => {
    const reachable = SOURCE_PROVIDER_ROUTES.map(route => resolveSourceProviderId(
      route.platform, "field" in route ? { [route.field]: route.value } : {},
    ));
    expect(reachable.sort()).toEqual(SOURCE_PROVIDER_DESCRIPTORS.map(provider => provider.id).sort());
  });
});
