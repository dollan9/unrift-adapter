import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { assertTimeZone } from "./time.js";

export type StorageDriver = "hidrive" | "local";

export interface HiDriveConfig {
  apiBaseUrl: string;
  tokenUrl: string;
  clientId: string | null;
  clientSecret: string | null;
  refreshToken: string | null;
  accessToken: string | null;
  rootPath: string;
}

export interface Config {
  port: number;
  bindAddress: string;
  apiToken: string;
  protocolVersion: string;
  timezone: string;
  rateLimitPerMinute: number;
  readOnly: boolean;
  storageDriver: StorageDriver;
  localDir: string | null;
  hidrive: HiDriveConfig | null;
  storageTotalBytes: number | null;
  stateDir: string;
  backupDir: string;
  restoreDir: string;
  schedulerEnabled: boolean;
  backupConcurrency: number;
  maxScanFiles: number;
  verifyBackupsAfterWrite: boolean;
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string, fallback = ""): string {
  return (env[key] ?? fallback).trim();
}

function int(env: Env, key: string, fallback: number): number {
  const raw = str(env, key);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${key} must be a non-negative integer`);
  }
  return value;
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const raw = str(env, key).toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new Error(`${key} must be true or false`);
}

function absolute(value: string, key: string): string {
  const path = resolve(value);
  if (!path.startsWith("/")) throw new Error(`${key} must resolve to an absolute path`);
  return path;
}

function normalizeRemotePath(path: string): string {
  const withSlash = path.startsWith("/") ? path : `/${path}`;
  const parts: string[] = [];
  for (const part of withSlash.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") throw new Error("HIDRIVE_ROOT_PATH may not contain '..'");
    parts.push(part);
  }
  return `/${parts.join("/")}`.replace(/\/+$/, "") || "/";
}

function readTokenFile(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error("HIDRIVE_TOKEN_FILE is not a regular file");
  if ((stat.mode & 0o077) !== 0) {
    throw new Error("HIDRIVE_TOKEN_FILE must not be readable by group or others (chmod 600)");
  }
  const value = readFileSync(path, "utf8").trim();
  if (!value) throw new Error("HIDRIVE_TOKEN_FILE is empty");
  return value;
}

export function loadConfig(env: Env = process.env): Config {
  const apiToken = str(env, "UNRIFT_API_TOKEN");
  if (!apiToken) {
    throw new Error("UNRIFT_API_TOKEN is required");
  }
  if (apiToken.length < 16) {
    throw new Error("UNRIFT_API_TOKEN must be at least 16 characters");
  }

  const timezone = str(env, "UNRIFT_TIMEZONE", "Europe/Stockholm");
  assertTimeZone(timezone);

  const protocolVersion = str(env, "UNRIFT_PROTOCOL_VERSION", "1.0");
  if (protocolVersion !== "1.0") {
    throw new Error("UNRIFT_PROTOCOL_VERSION currently supports only 1.0");
  }

  const driverRaw = str(env, "STORAGE_DRIVER", "hidrive").toLowerCase();
  if (driverRaw !== "hidrive" && driverRaw !== "local") {
    throw new Error('STORAGE_DRIVER must be "hidrive" or "local"');
  }
  const storageDriver: StorageDriver = driverRaw;

  const stateDir = absolute(str(env, "STATE_DIR", ".unrift/state"), "STATE_DIR");
  const backupDir = absolute(str(env, "BACKUP_DIR", ".unrift/backups"), "BACKUP_DIR");
  const restoreDir = absolute(str(env, "RESTORE_DIR", ".unrift/restore"), "RESTORE_DIR");

  if (new Set([stateDir, backupDir, restoreDir]).size !== 3) {
    throw new Error("STATE_DIR, BACKUP_DIR and RESTORE_DIR must be distinct");
  }

  const localDir = str(env, "LOCAL_STORAGE_DIR")
    ? absolute(str(env, "LOCAL_STORAGE_DIR"), "LOCAL_STORAGE_DIR")
    : null;

  let hidrive: HiDriveConfig | null = null;
  if (storageDriver === "hidrive") {
    const accessToken = str(env, "HIDRIVE_ACCESS_TOKEN") || null;
    const refreshToken =
      str(env, "HIDRIVE_REFRESH_TOKEN") ||
      (str(env, "HIDRIVE_TOKEN_FILE") ? readTokenFile(str(env, "HIDRIVE_TOKEN_FILE")) : null);
    const clientId = str(env, "HIDRIVE_CLIENT_ID") || null;
    const clientSecret = str(env, "HIDRIVE_CLIENT_SECRET") || null;
    if (!accessToken && !refreshToken) {
      throw new Error(
        "HiDrive storage requires HIDRIVE_REFRESH_TOKEN (or HIDRIVE_ACCESS_TOKEN for tests)",
      );
    }
    if (!accessToken && (!clientId || !clientSecret)) {
      throw new Error("HiDrive token refresh requires HIDRIVE_CLIENT_ID and HIDRIVE_CLIENT_SECRET");
    }
    hidrive = {
      apiBaseUrl: str(env, "HIDRIVE_API_BASE_URL", "https://api.hidrive.strato.com/2.1").replace(
        /\/+$/,
        "",
      ),
      tokenUrl: str(env, "HIDRIVE_TOKEN_URL", "https://my.hidrive.com/oauth2/token"),
      clientId,
      clientSecret,
      refreshToken,
      accessToken,
      rootPath: normalizeRemotePath(str(env, "HIDRIVE_ROOT_PATH", "/Unrift")),
    };
  } else if (!localDir) {
    throw new Error("LOCAL_STORAGE_DIR is required when STORAGE_DRIVER=local");
  }

  const totalRaw = str(env, "STORAGE_TOTAL_BYTES");
  let storageTotalBytes: number | null = null;
  if (totalRaw) {
    const value = Number(totalRaw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error("STORAGE_TOTAL_BYTES must be a positive integer");
    }
    storageTotalBytes = value;
  }

  return {
    port: int(env, "PORT", 8787),
    bindAddress: str(env, "BIND_ADDRESS", "0.0.0.0"),
    apiToken,
    protocolVersion,
    timezone,
    rateLimitPerMinute: Math.max(1, int(env, "RATE_LIMIT_PER_MINUTE", 600)),
    readOnly: bool(env, "CONFIG_READ_ONLY", false),
    storageDriver,
    localDir,
    hidrive,
    storageTotalBytes,
    stateDir,
    backupDir,
    restoreDir,
    schedulerEnabled: bool(env, "SCHEDULER_ENABLED", true),
    backupConcurrency: Math.min(8, Math.max(1, int(env, "BACKUP_CONCURRENCY", 2))),
    maxScanFiles: Math.max(100, int(env, "MAX_SCAN_FILES", 50_000)),
    verifyBackupsAfterWrite: bool(env, "VERIFY_BACKUPS_AFTER_WRITE", true),
  };
}

/** Exposed for tests: redacted view of the loaded configuration. */
export function describeConfig(config: Config): Record<string, unknown> {
  return {
    port: config.port,
    timezone: config.timezone,
    storageDriver: config.storageDriver,
    localDir: config.localDir,
    hidriveBaseUrl: config.hidrive?.apiBaseUrl ?? null,
    hidriveRoot: config.hidrive?.rootPath ?? null,
    stateDir: config.stateDir,
    backupDir: config.backupDir,
    restoreDir: config.restoreDir,
    readOnly: config.readOnly,
    scheduler: config.schedulerEnabled,
    rateLimitPerMinute: config.rateLimitPerMinute,
    apiTokenConfigured: Boolean(config.apiToken),
    refreshTokenConfigured: Boolean(config.hidrive?.refreshToken),
  };
}
