import { loadApiCredentials } from "@/db/queries";

export const SUMMARY_CREDENTIAL_KEYS = [
  "SUMMARY_PROVIDER",
  "SUMMARY_BASE_URL",
  "SUMMARY_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "ARK_API_KEY",
  "VOLCENGINE_API_KEY",
  "SUMMARY_MODEL",
  "SUMMARY_SKIP_PLATFORMS",
  "SUMMARY_MAX_INPUT_CHARS",
  "SUMMARY_MAX_CONCURRENCY",
  "SUMMARY_REQUESTS_PER_MINUTE",
  "SUMMARY_REQUEST_INTERVAL_MS",
  "SUMMARY_TIMEOUT_SECONDS",
  "SUMMARY_INPUT_COST_PER_1M_USD",
  "SUMMARY_OUTPUT_COST_PER_1M_USD",
];

// Simultaneous analysis and projection must see the same persisted model
// configuration. Share only the in-flight read, never cache finished results.
let loading: ReturnType<typeof loadApiCredentials> | undefined;

export async function refreshSummaryCredentials(extraKeys: readonly string[] = []) {
  loading ??= loadApiCredentials().finally(() => { loading = undefined; });
  const byKey = new Map((await loading).map(row => [row.key, row.value]));
  for (const key of [...SUMMARY_CREDENTIAL_KEYS, ...extraKeys]) {
    const value = byKey.get(key);
    if (value !== undefined) process.env[key] = value;
  }
}
