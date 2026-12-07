import { Readable } from "node:stream";
import type { HiDriveConfig } from "../../config.js";
import { ApiError } from "../../errors.js";
import { normalizeVirtualPath, virtualSegments } from "../../paths.js";
import { RangeNotSatisfiable } from "../local.js";
import {
  compareEntries,
  StorageNotFoundError,
  type Capacity,
  type ListOptions,
  type ReadResult,
  type RangeOptions,
  type StorageEntry,
  type StorageListing,
  type StorageProvider,
  type StorageStat,
} from "../types.js";
import { HiDriveTokenManager } from "./auth.js";
import { HiDriveClient } from "./client.js";

function remotePath(root: string, virtual: string): string {
  const segments = virtualSegments(virtual);
  if (root === "/") return virtual;
  return segments.length ? `${root}/${segments.join("/")}` : root;
}

function sortParam(sort: ListOptions["sort"], direction: ListOptions["direction"]): string {
  const field = sort === "modified" ? "mtime" : sort;
  return `${direction === "desc" ? "-" : ""}${field}`;
}

export class HiDriveStorage implements StorageProvider {
  readonly kind = "hidrive" as const;
  readonly label = "hidrive";
  private readonly client: HiDriveClient;

  constructor(
    private readonly config: HiDriveConfig,
    private readonly totalBytes: number | null,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.client = new HiDriveClient({
      baseUrl: config.apiBaseUrl,
      tokenManager: new HiDriveTokenManager(config, fetchImpl),
      fetchImpl,
    });
  }

  async list(path: string, options: ListOptions): Promise<StorageListing> {
    const normalized = normalizeVirtualPath(path);
    try {
      const page = await this.client.list(remotePath(this.config.rootPath, normalized), {
        offset: options.offset,
        limit: options.limit,
        sort: sortParam(options.sort, options.direction),
      });
      const entries: StorageEntry[] = page.entries
        .filter((entry) => entry.type !== "symlink")
        .map((entry) => ({
          name: entry.name,
          path:
            normalized === "/" ? `/${entry.name}` : `${normalized}/${entry.name}`,
          type: entry.type === "dir" ? "directory" : "file",
          bytes: entry.type === "dir" ? null : entry.size,
          modifiedAt: entry.modifiedAt ?? new Date(0).toISOString(),
          checksum: null,
        }));
      // HiDrive applies the sort; re-sort locally as well so pagination stays
      // stable if a backend ignores an unknown sort field.
      entries.sort((a, b) => compareEntries(a, b, options.sort, options.direction));
      return { path: normalized, total: page.total, entries };
    } catch (error) {
      if (error instanceof StorageNotFoundError) {
        throw ApiError.notFound(`Directory not found: ${normalized}`);
      }
      throw error;
    }
  }

  async stat(path: string): Promise<StorageStat> {
    const normalized = normalizeVirtualPath(path);
    try {
      const entry = await this.client.stat(remotePath(this.config.rootPath, normalized));
      const name = normalized.split("/").filter(Boolean).pop() ?? "";
      return {
        path: normalized,
        name,
        type: entry.type === "dir" ? "directory" : "file",
        size: entry.type === "dir" ? null : entry.size,
        modifiedAt: entry.modifiedAt ?? new Date(0).toISOString(),
      };
    } catch (error) {
      if (error instanceof StorageNotFoundError) {
        throw ApiError.notFound(`Object not found: ${normalized}`);
      }
      throw error;
    }
  }

  async read(path: string, range?: RangeOptions): Promise<ReadResult> {
    const normalized = normalizeVirtualPath(path);
    const meta = await this.stat(normalized);
    if (meta.type !== "file") throw ApiError.validation("Object is not a file");
    const size = meta.size ?? 0;

    if (range && range.start >= size) throw new RangeNotSatisfiable(size);
    const response = await this.client.download(remotePath(this.config.rootPath, normalized), range);
    if (range && range.start > 0 && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError(
        502,
        "PROTOCOL",
        "The storage backend ignored the Range header; resume is not possible.",
      );
    }
    if (!response.body) {
      throw new ApiError(502, "PROTOCOL", "The storage backend returned an empty body.");
    }

    const contentLengthHeader = response.headers.get("content-length");
    const contentLength = contentLengthHeader ? Number(contentLengthHeader) : range ? undefined : size;
    if (contentLength !== undefined && !Number.isFinite(contentLength)) {
      throw new ApiError(502, "PROTOCOL", "The storage backend returned an invalid length.");
    }
    const contentRange = response.headers.get("content-range");

    return {
      stream: Readable.fromWeb(response.body as never),
      size,
      contentLength:
        contentLength ?? (range ? size - range.start : size),
      contentRange,
    };
  }

  async capacity(): Promise<Capacity> {
    return { usedBytes: null, totalBytes: this.totalBytes };
  }

  async health(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.client.isHealthy(this.config.rootPath),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 3000);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
