import { logger } from "./logger.js";
import type { ChecksumStore } from "./checksums.js";
import type { StorageProvider, StorageEntry } from "./storage/types.js";
import { normalizeVirtualPath } from "./paths.js";

export interface ScanFile {
  path: string;
  size: number;
  modifiedAt: string;
  verified: boolean;
}

export interface ScanCategory {
  id: string;
  name: string;
  bytes: number;
  fileCount: number;
  lastModifiedAt: string;
  verified: boolean;
}

export interface ScanResult {
  files: ScanFile[];
  usedBytes: number;
  categories: ScanCategory[];
  truncated: boolean;
  scannedAt: string;
}

interface Cache {
  at: number;
  result: ScanResult;
}

/**
 * Depth-first walk of the virtual storage tree with a file cap. Results are
 * cached briefly so /overview and /storage/summary on one screen do not walk
 * the tree twice.
 */
export class ScanService {
  private cache: Cache | null = null;
  private inflight: Promise<ScanResult> | null = null;

  constructor(
    private readonly storage: StorageProvider,
    private readonly checksums: ChecksumStore,
    private readonly maxFiles: number,
    private readonly ttlMs = 60_000,
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  async get(force = false): Promise<ScanResult> {
    if (!force && this.cache && Date.now() - this.cache.at < this.ttlMs) {
      return this.cache.result;
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.walk()
      .then((result) => {
        this.cache = { at: Date.now(), result };
        return result;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async walk(): Promise<ScanResult> {
    const files: ScanFile[] = [];
    let usedBytes = 0;
    let truncated = false;
    const queue: string[] = ["/"];
    const categories = new Map<string, ScanCategory>();

    while (queue.length > 0) {
      if (files.length >= this.maxFiles) {
        truncated = true;
        break;
      }
      const dir = queue.shift()!;
      let entries: StorageEntry[];
      try {
        entries = await this.listAll(dir, this.maxFiles - files.length);
      } catch (error) {
        if (dir === "/") throw error;
        logger.warn("Skipping unreadable directory during scan", {
          path: dir,
          reason: (error as Error).message,
        });
        continue;
      }

      for (const entry of entries) {
        if (entry.type === "directory") {
          queue.push(entry.path);
          continue;
        }
        if (files.length >= this.maxFiles) {
          truncated = true;
          break;
        }
        const size = entry.bytes ?? 0;
        const stat = {
          path: entry.path,
          name: entry.name,
          type: "file" as const,
          size,
          modifiedAt: entry.modifiedAt,
        };
        files.push({
          path: entry.path,
          size,
          modifiedAt: entry.modifiedAt,
          verified: this.checksums.hasVerified(entry.path, stat),
        });
        usedBytes += size;

        const top = entry.path === "/" ? "" : entry.path.split("/")[1] ?? "";
        const key = top || "root-files";
        let category = categories.get(key);
        if (!category) {
          category = {
            id: `cat_${key}`,
            name: top || "Root files",
            bytes: 0,
            fileCount: 0,
            lastModifiedAt: entry.modifiedAt,
            verified: true,
          };
          categories.set(key, category);
        }
        category.bytes += size;
        category.fileCount += 1;
        if (Date.parse(entry.modifiedAt) > Date.parse(category.lastModifiedAt)) {
          category.lastModifiedAt = entry.modifiedAt;
        }
        if (!files[files.length - 1]!.verified) category.verified = false;
      }
    }

    return {
      files,
      usedBytes,
      categories: [...categories.values()].sort((a, b) => b.bytes - a.bytes),
      truncated,
      scannedAt: new Date().toISOString(),
    };
  }

  async listAll(path: string, cap: number): Promise<StorageEntry[]> {
    const normalized = normalizeVirtualPath(path);
    const out: StorageEntry[] = [];
    let offset = 0;
    const limit = 200;
    for (let guard = 0; guard < 10_000; guard += 1) {
      const page = await this.storage.list(normalized, {
        offset,
        limit,
        sort: "name",
        direction: "asc",
      });
      out.push(...page.entries);
      offset += page.entries.length;
      if (page.entries.length === 0 || offset >= page.total || out.length >= cap) break;
    }
    return out;
  }
}
