// First match wins in both the collector and the worker's SQL scheduler.
// Each platform ends with the fallback used by older monitor configurations.
export const SOURCE_PROVIDER_ROUTES = [
  { platform: "x", field: "provider", value: "x_grok", id: "x_grok" },
  { platform: "x", id: "x_official" },
  { platform: "wechat", field: "kind", value: "keyword_rule", id: "wechat_keyword" },
  { platform: "wechat", field: "provider", value: "zlzchat", id: "wechat_zlzchat" },
  { platform: "wechat", id: "wechat_werss" },
  { platform: "web_search", field: "provider", value: "tavily", id: "web_tavily" },
  { platform: "web_search", field: "provider", value: "serper", id: "web_serper" },
  { platform: "web_search", id: "web_brave" },
  { platform: "trendradar", id: "trendradar" },
] as const;

export type SourceProviderId = (typeof SOURCE_PROVIDER_ROUTES)[number]["id"];
