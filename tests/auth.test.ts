import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const dbMocks = vi.hoisted(() => ({
  loadApiCredentials: vi.fn(),
  saveApiCredentials: vi.fn(),
}));

vi.mock("@/db/queries", () => dbMocks);

import {
  ADMIN_COOKIE,
  adminCredentialsMatch,
  adminSessionCookieValue,
  changeAdminPassword,
  getAdminSessionSecret,
  getAdminToken,
  getAdminUsername,
  hashAdminPassword,
  pageCookieOk,
  passwordMatchesHash,
  requireWriteAuth,
  verifySessionCookie,
} from "@/lib/auth";

const TOKEN = "unit-test-api-token-123";
const PASSWORD = "unit-test-admin-password";

beforeEach(() => {
  // Keep local admin settings out of the default-account and fallback tests.
  for (const key of ["ADMIN_API_TOKEN", "ADMIN_USERNAME", "ADMIN_PASSWORD", "ADMIN_SESSION_SECRET"]) {
    vi.stubEnv(key, undefined);
  }
  dbMocks.loadApiCredentials.mockResolvedValue([]);
  dbMocks.saveApiCredentials.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function req(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/monitors", { headers });
}

function signedSession(secret: string, parts: Array<string | number>): string {
  const payload = parts.join(":");
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${Buffer.from(payload).toString("base64url")}:${sig}`;
}

describe("管理员账号登录", () => {
  it("默认账号为 admin，并校验独立密码", async () => {
    process.env.ADMIN_PASSWORD = PASSWORD;
    expect(getAdminUsername()).toBe("admin");
    await expect(adminCredentialsMatch("admin", PASSWORD)).resolves.toBe(true);
    await expect(adminCredentialsMatch("root", PASSWORD)).resolves.toBe(false);
    await expect(adminCredentialsMatch("admin", `${PASSWORD}-wrong`)).resolves.toBe(false);
  });

  it("支持自定义管理员账号", async () => {
    process.env.ADMIN_USERNAME = "jianwei";
    process.env.ADMIN_PASSWORD = PASSWORD;
    await expect(adminCredentialsMatch("jianwei", PASSWORD)).resolves.toBe(true);
  });

  it("API token 不能兼任网页登录密码", async () => {
    process.env.ADMIN_API_TOKEN = TOKEN;
    await expect(adminCredentialsMatch("admin", TOKEN)).resolves.toBe(false);
  });

  it("数据库密码哈希优先于环境变量密码", async () => {
    const storedHash = hashAdminPassword("changed-password");
    dbMocks.loadApiCredentials.mockResolvedValue([
      { key: "ADMIN_LOGIN_PASSWORD_HASH", value: storedHash },
      { key: "ADMIN_LOGIN_SESSION_SECRET", value: "rotated-secret" },
    ]);
    process.env.ADMIN_PASSWORD = PASSWORD;
    await expect(adminCredentialsMatch("admin", "changed-password")).resolves.toBe(true);
    await expect(adminCredentialsMatch("admin", PASSWORD)).resolves.toBe(false);
  });

  it("scrypt 密码哈希可校验且不包含明文", () => {
    const storedHash = hashAdminPassword(PASSWORD);
    expect(storedHash).not.toContain(PASSWORD);
    expect(passwordMatchesHash(PASSWORD, storedHash)).toBe(true);
    expect(passwordMatchesHash("wrong-password", storedHash)).toBe(false);
  });

  it("修改密码时保存哈希并轮换会话密钥", async () => {
    process.env.ADMIN_PASSWORD = PASSWORD;
    const nextSecret = await changeAdminPassword(PASSWORD, "shorter-password");
    expect(nextSecret).toBeTruthy();
    expect(dbMocks.saveApiCredentials).toHaveBeenCalledOnce();
    const saved = dbMocks.saveApiCredentials.mock.calls[0][0] as { key: string; value: string }[];
    const passwordRow = saved.find((row) => row.key === "ADMIN_LOGIN_PASSWORD_HASH");
    expect(passwordRow).toBeTruthy();
    expect(passwordMatchesHash("shorter-password", passwordRow!.value)).toBe(true);
  });

  it("派生会话可访问页面且不会保存原密码", async () => {
    process.env.ADMIN_PASSWORD = PASSWORD;
    const secret = getAdminSessionSecret();
    expect(secret).toBe(PASSWORD);
    const session = await adminSessionCookieValue(secret!);
    expect(session).not.toContain(PASSWORD);
    await expect(pageCookieOk(session)).resolves.toBe(true);
    await expect(pageCookieOk(PASSWORD)).resolves.toBe(false);
  });

  it("拒绝签名正确但版本或身份字段不合法的 v4 会话", async () => {
    process.env.ADMIN_PASSWORD = PASSWORD;
    const now = Math.floor(Date.now() / 1000);
    const base = ["admin", now, now + 3600, "session-id", "v4", 1] as const;

    await expect(verifySessionCookie(signedSession(PASSWORD, [...base]))).resolves.toBe("admin");
    await expect(verifySessionCookie(signedSession(PASSWORD, [
      "other-user", ...base.slice(1),
    ]))).resolves.toBeNull();
    await expect(verifySessionCookie(signedSession(PASSWORD, [
      ...base.slice(0, 4), "v3", 1,
    ]))).resolves.toBeNull();
    await expect(verifySessionCookie(signedSession(PASSWORD, [
      ...base.slice(0, 5), "not-a-version",
    ]))).resolves.toBeNull();

    dbMocks.loadApiCredentials.mockResolvedValue([
      { key: "ADMIN_SESSION_VERSION", value: "2" },
    ]);
    await expect(verifySessionCookie(signedSession(PASSWORD, [...base]))).resolves.toBeNull();
    await expect(verifySessionCookie(signedSession(PASSWORD, [
      ...base.slice(0, 5), 3,
    ]))).resolves.toBeNull();
  });
});

describe("requireWriteAuth", () => {
  it("完全未配置鉴权时也拒绝写操作", async () => {
    expect(getAdminToken()).toBeUndefined();
    expect((await requireWriteAuth(req()))?.status).toBe(401);
    await expect(pageCookieOk(undefined)).resolves.toBe(false);
  });

  it("配置密码后拒绝未登录的写操作", async () => {
    process.env.ADMIN_PASSWORD = PASSWORD;
    expect((await requireWriteAuth(req()))?.status).toBe(401);
  });

  it("登录会话可执行后台同源写操作", async () => {
    process.env.ADMIN_PASSWORD = PASSWORD;
    const session = await adminSessionCookieValue(getAdminSessionSecret()!);
    await expect(requireWriteAuth(req({ cookie: `${ADMIN_COOKIE}=${session}` }))).resolves.toBeNull();
  });

  it("拒绝伪造的会话 cookie", async () => {
    process.env.ADMIN_PASSWORD = PASSWORD;
    expect((await requireWriteAuth(req({ cookie: `${ADMIN_COOKIE}=nope` })))?.status).toBe(401);
  });

  it("保留正确的 Bearer API token 供脚本调用", async () => {
    process.env.ADMIN_PASSWORD = PASSWORD;
    process.env.ADMIN_API_TOKEN = TOKEN;
    await expect(requireWriteAuth(req({ authorization: `Bearer ${TOKEN}` }))).resolves.toBeNull();
  });

  it("拒绝错误的 Bearer API token", async () => {
    process.env.ADMIN_API_TOKEN = TOKEN;
    expect((await requireWriteAuth(req({ authorization: `Bearer wrong-${TOKEN}` })))?.status).toBe(401);
  });

  it("Bearer 前缀大小写不敏感", async () => {
    process.env.ADMIN_API_TOKEN = TOKEN;
    await expect(requireWriteAuth(req({ authorization: `bEaReR ${TOKEN}` }))).resolves.toBeNull();
  });
});
