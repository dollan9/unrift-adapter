import { createApplication, type Application } from "../../src/app.js";
import { loadConfig, type Config } from "../../src/config.js";
import { join } from "node:path";

export const TEST_TOKEN = "test-token-0123456789abcdef";

export interface TestContext {
  app: Application;
  config: Config;
  base: string;
  token: string;
  root: string;
  close: () => Promise<void>;
}

export function testEnv(root: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    UNRIFT_API_TOKEN: TEST_TOKEN,
    UNRIFT_TIMEZONE: "Europe/Stockholm",
    STORAGE_DRIVER: "local",
    LOCAL_STORAGE_DIR: join(root, "storage"),
    STATE_DIR: join(root, "state"),
    BACKUP_DIR: join(root, "backups"),
    RESTORE_DIR: join(root, "restore"),
    SCHEDULER_ENABLED: "false",
    BIND_ADDRESS: "127.0.0.1",
    RATE_LIMIT_PER_MINUTE: "5000",
    VERIFY_BACKUPS_AFTER_WRITE: "true",
    ...overrides,
  };
}

export async function startTestApp(
  root: string,
  overrides: Record<string, string> = {},
): Promise<TestContext> {
  const config = loadConfig(testEnv(root, overrides));
  const app = await createApplication(config, { startScheduler: false });
  const port = await app.listen(0);
  return {
    app,
    config,
    base: `http://127.0.0.1:${port}`,
    token: config.apiToken,
    root,
    close: () => app.close(),
  };
}

export interface ApiResult {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

export async function api(
  ctx: Pick<TestContext, "base" | "token">,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string | null;
    key?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
  } = {},
): Promise<ApiResult> {
  const headers = new Headers(options.headers);
  const token = options.token === undefined ? ctx.token : options.token;
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  if (options.key) headers.set("Idempotency-Key", options.key);
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(`${ctx.base}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  const text = (options.method ?? "GET").toUpperCase() === "HEAD" ? "" : await response.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}

export async function waitForJob(
  ctx: Pick<TestContext, "base" | "token">,
  jobId: string,
  timeoutMs = 20_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await api(ctx, `/api/v1/jobs/${jobId}`);
    if (result.status !== 200) throw new Error(`Job ${jobId} returned ${result.status}`);
    if (result.json.status === "completed" || result.json.status === "failed") {
      return result.json;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

export async function createBackupViaApi(
  ctx: Pick<TestContext, "base" | "token">,
  key: string,
): Promise<any> {
  const created = await api(ctx, "/api/v1/backups", {
    method: "POST",
    key,
    body: { type: "manual" },
  });
  if (created.status !== 202) {
    throw new Error(`Backup request failed: ${created.status} ${created.text}`);
  }
  return waitForJob(ctx, created.json.id);
}
