import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { monitors, runtimeHealth } from "@/db/schema";
import { refreshSummaryCredentials } from "@/lib/summary-credentials";
import { isWechatKeywordRuleConfig } from "@/connectors/types";
import { createWeRssConnector } from "@/connectors/factory";
import { workerLog } from "./logger";

// API 凭据键名（与 .env / factory.ts / summarizer.ts 保持一致）。
// worker 每轮采集前把它们从数据库刷新进 process.env，使后台保存后立即生效；
// DB 中未配置的键保留容器启动时的 env 值，且只同步已知键，避免误覆盖其他环境变量。
const CREDENTIAL_KEYS = [
  "X_BEARER_TOKEN",
  "BRAVE_SEARCH_API_KEY",
  "TAVILY_API_KEY",
  "SERPER_API_KEY",
  "WERSS_ACCESS_KEY",
  "ZLZCHAT_BASE_URL",
  "ZLZCHAT_API_KEY",
  "WECHAT_DIRECT_FALLBACK_ENABLED",
  "WECHAT_FALLBACK_BASE_URL",
];

export async function refreshCredentials(): Promise<void> {
  try {
    await refreshSummaryCredentials(CREDENTIAL_KEYS);
  } catch (err) {
    workerLog.warn("credentials.refresh.failed", { error: err });
  }
}

const WERSS_TASK_REFRESH_INTERVAL_MS = 15 * 60_000;
let lastWeRssTaskRefreshAt = 0;
let lastWeRssAuthCheckAt = 0;

const WERSS_AUTH_CHECK_INTERVAL_MS = Math.max(
  1,
  Number(process.env.WERSS_AUTH_CHECK_INTERVAL_HOURS) || 6,
) * 60 * 60 * 1000;
const WERSS_AUTH_REFRESH_BEFORE_SECONDS = Math.max(
  1,
  Number(process.env.WERSS_AUTH_REFRESH_BEFORE_HOURS) || 48,
) * 60 * 60;

async function saveWeRssAuthHealth(
  status: "ok" | "warning" | "auth_required" | "error",
  detail: Record<string, unknown>,
  now = new Date(),
): Promise<void> {
  await db.insert(runtimeHealth).values({
    service: "werss_auth",
    status,
    lastHeartbeatAt: now,
    detail,
  }).onConflictDoUpdate({
    target: runtimeHealth.service,
    set: { status, lastHeartbeatAt: now, detail },
  });
}

async function maybeGuardWeRssAuthorization(now = Date.now()): Promise<void> {
  if (now - lastWeRssAuthCheckAt < WERSS_AUTH_CHECK_INTERVAL_MS) return;
  const [subscription] = await db.select({ id: monitors.id }).from(monitors).where(and(
    eq(monitors.enabled, true), eq(monitors.platform, "wechat"),
    sql`coalesce(${monitors.config}->>'provider', '') <> 'zlzchat'`,
    sql`coalesce(${monitors.config}->>'kind', '') <> 'keyword_rule'`,
  )).limit(1);
  if (!subscription) return;
  lastWeRssAuthCheckAt = now;
  const connector = createWeRssConnector();
  try {
    let session = await connector.sessionStatus();
    if (!session.authenticated) {
      await saveWeRssAuthHealth("auth_required", {
        account: session.account ?? null,
        expiryTimestamp: session.expiry_timestamp ?? null,
        remainingSeconds: session.remaining_seconds ?? 0,
        message: "微信公众号授权已失效，请打开 WeRSS 扫码恢复",
      });
      workerLog.warn("werss.authorization.required", {
        account: session.account ?? null,
        expiryTimestamp: session.expiry_timestamp ?? null,
      });
      return;
    }

    const remaining = typeof session.remaining_seconds === "number"
      ? session.remaining_seconds
      : null;
    let refreshed = false;
    if (remaining !== null && remaining <= WERSS_AUTH_REFRESH_BEFORE_SECONDS) {
      session = await connector.refreshSession();
      refreshed = true;
    }
    const nextRemaining = typeof session.remaining_seconds === "number"
      ? session.remaining_seconds
      : null;
    await saveWeRssAuthHealth(nextRemaining === null ? "warning" : "ok", {
      account: session.account ?? null,
      expiryTimestamp: session.expiry_timestamp ?? null,
      remainingSeconds: nextRemaining,
      refreshed,
      lastRefreshAt: refreshed ? new Date(now).toISOString() : null,
      message: nextRemaining === null ? "授权有效，但 WeRSS 未返回到期时间" : "微信公众号授权有效",
    });
    if (refreshed) {
      workerLog.info("werss.authorization.refreshed", {
        account: session.account ?? null,
        expiryTimestamp: session.expiry_timestamp ?? null,
        remainingSeconds: nextRemaining,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await saveWeRssAuthHealth("error", { message: message.slice(0, 300) });
    workerLog.warn("werss.authorization.guard_failed", { errorMessage: message });
  }
}

async function maybeEnsureWeRssCollectionTask(now = Date.now()): Promise<void> {
  if (now - lastWeRssTaskRefreshAt < WERSS_TASK_REFRESH_INTERVAL_MS) return;
  const rows = await db
    .select({ name: monitors.name, config: monitors.config })
    .from(monitors)
    .where(and(eq(monitors.enabled, true), eq(monitors.platform, "wechat")));
  const feeds = rows.flatMap((row) => {
    if (isWechatKeywordRuleConfig(row.config) || row.config.provider === "zlzchat") return [];
    const mpId = typeof row.config.mpId === "string" ? row.config.mpId.trim() : "";
    if (!mpId) return [];
    const mpName = typeof row.config.mpName === "string" && row.config.mpName.trim()
      ? row.config.mpName.trim()
      : row.name;
    return [{ mpId, mpName }];
  });
  if (!feeds.length) {
    lastWeRssTaskRefreshAt = now;
    return;
  }
  const cron = process.env.WERSS_COLLECTION_CRON?.trim() || "17 */3 * * *";
  const result = await createWeRssConnector().ensureCollectionTask(feeds, cron);
  lastWeRssTaskRefreshAt = now;
  if (result.changed) {
    workerLog.info("werss.collection_task.synced", { feedCount: result.feedCount, cron });
  }
}

export async function prepareCollectors() {
  await maybeGuardWeRssAuthorization();
  try {
    await maybeEnsureWeRssCollectionTask();
  } catch (error) {
    workerLog.warn("werss.collection_task.sync_failed", { error });
  }
}
