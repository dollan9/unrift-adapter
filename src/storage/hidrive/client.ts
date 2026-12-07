import { ApiError } from "../../errors.js";
import { StorageNotFoundError } from "../types.js";
import type { HiDriveTokenManager } from "./auth.js";

const LIST_FIELDS = [
  "id",
  "name",
  "path",
  "type",
  "size",
  "mtime",
  "mime_type",
  "nmembers",
  "readable",
  "writable",
].join(",");

const META_FIELDS = ["id", "name", "path", "type", "size", "mtime", "mime_type", "nmembers"].join(
  ",",
);

export interface HiDriveEntry {
  name: string;
  path: string;
  type: "dir" | "file" | "symlink";
  size: number | null;
  modifiedAt: string | null;
}

export interface HiDriveListPage {
  entries: HiDriveEntry[];
  total: number;
}

export interface HiDriveClientOptions {
  baseUrl: string;
  tokenManager: HiDriveTokenManager;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? decode(value) : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function asIso(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const millis = value > 1_000_000_000_000 ? value : value * 1000;
    const date = new Date(millis);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    if (/^\d+$/.test(value)) return asIso(Number(value));
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function normalizeEntry(raw: Record<string, unknown>): HiDriveEntry {
  const type = raw.type === "dir" || raw.type === "file" || raw.type === "symlink" ? raw.type : "file";
  return {
    name: asString(raw.name) ?? "",
    path: asString(raw.path) ?? "",
    type,
    size: asNumber(raw.size),
    modifiedAt: asIso(raw.mtime),
  };
}

/**
 * HiDrive API 2.1 client (same endpoints as the panel's driver: /dir, /meta,
 * /file). Errors are reduced to short, non-leaky adapter errors.
 */
export class HiDriveClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: HiDriveClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  private async send(
    method: string,
    resource: string,
    query: Record<string, string | undefined>,
    init: RequestInit = {},
    attempt = 0,
  ): Promise<Response> {
    const url = new URL(`${this.baseUrl}/${resource.replace(/^\/+/, "")}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await this.options.tokenManager.get(attempt > 0)}`);
    headers.set("Accept", "application/json");

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...init,
        method,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw ApiError.unavailable("The storage backend could not be reached.");
    }

    if (response.status === 401 && attempt === 0) {
      return this.send(method, resource, query, init, 1);
    }
    if (response.status === 404) {
      throw new StorageNotFoundError();
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError(
        502,
        "UNAVAILABLE",
        "The storage backend rejected the request.",
        { upstreamStatus: response.status },
      );
    }
    return response;
  }

  async list(
    path: string,
    options: { offset: number; limit: number; sort?: string },
  ): Promise<HiDriveListPage> {
    const response = await this.send("GET", "dir", {
      path,
      members: "all",
      fields: LIST_FIELDS,
      limit: `${options.offset},${options.limit}`,
      sort: options.sort,
    });
    let data: Record<string, unknown>;
    try {
      data = (await response.json()) as Record<string, unknown>;
    } catch {
      throw new ApiError(502, "PROTOCOL", "The storage backend returned invalid JSON.");
    }
    const members = Array.isArray(data.members) ? (data.members as Record<string, unknown>[]) : [];
    return {
      entries: members.map(normalizeEntry),
      total: asNumber(data.nmembers) ?? members.length,
    };
  }

  async stat(path: string): Promise<HiDriveEntry> {
    const response = await this.send("GET", "meta", { path, fields: META_FIELDS });
    try {
      return normalizeEntry((await response.json()) as Record<string, unknown>);
    } catch {
      throw new ApiError(502, "PROTOCOL", "The storage backend returned invalid JSON.");
    }
  }

  async download(path: string, range?: { start: number; end?: number }): Promise<Response> {
    const headers: Record<string, string> = {};
    if (range) {
      headers.Range = `bytes=${range.start}-${range.end ?? ""}`;
    }
    return this.send("GET", "file", { path }, { headers });
  }

  async isHealthy(path: string): Promise<boolean> {
    try {
      await this.stat(path);
      return true;
    } catch {
      return false;
    }
  }
}
