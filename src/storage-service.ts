import type { Config } from "./config.js";
import type { ChecksumStore } from "./checksums.js";
import { ApiError } from "./errors.js";
import { breadcrumbs, decodeCursor, encodeCursor, normalizeVirtualPath } from "./paths.js";
import type { ScanService } from "./scan.js";
import type {
  SortDirection,
  StorageEntry,
  StorageProvider,
  StorageSort,
  StorageStat,
} from "./storage/types.js";
import { compareEntries } from "./storage/types.js";

export interface DirectoryEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  bytes: number | null;
  modifiedAt: string;
  checksum: string | null;
  verified: boolean;
}

export interface DirectoryListing {
  path: string;
  breadcrumbs: { name: string; path: string }[];
  entries: DirectoryEntry[];
  total: number;
  nextCursor: string | null;
  limit: number;
}

interface Cursor {
  v: 1;
  o: number;
  path: string;
  sort: StorageSort;
  direction: SortDirection;
  search: string;
}

const SORTS: StorageSort[] = ["name", "size", "modified"];
const DIRECTIONS: SortDirection[] = ["asc", "desc"];
const MAX_LIST_ENTRIES = 20_000;

export class StorageService {
  constructor(
    private readonly config: Config,
    private readonly storage: StorageProvider,
    private readonly checksums: ChecksumStore,
    private readonly scan: ScanService,
  ) {}

  async list(input: {
    path: string;
    cursor?: string | null;
    limit?: number;
    search?: string;
    sort?: StorageSort;
    direction?: SortDirection;
  }): Promise<DirectoryListing> {
    const path = normalizeVirtualPath(input.path || "/");
    const limit = input.limit === undefined ? 25 : input.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw ApiError.validation("limit must be an integer between 1 and 100");
    }
    const sort = (input.sort ?? "name") as StorageSort;
    if (!SORTS.includes(sort)) {
      throw ApiError.validation("sort must be name, size or modified");
    }
    const direction = (input.direction ?? "asc") as SortDirection;
    if (!DIRECTIONS.includes(direction)) {
      throw ApiError.validation("direction must be asc or desc");
    }
    const search = (input.search ?? "").trim();
    if (search.length > 200) throw ApiError.validation("search is too long");

    let offset = 0;
    if (input.cursor) {
      const cursor = decodeCursor<Cursor>(input.cursor);
      if (
        cursor.v !== 1 ||
        !Number.isInteger(cursor.o) ||
        cursor.o < 0 ||
        cursor.path !== path ||
        cursor.sort !== sort ||
        cursor.direction !== direction ||
        cursor.search !== search
      ) {
        throw ApiError.validation("Cursor does not match this listing");
      }
      offset = cursor.o;
    }

    let entries = await this.fetchAll(path);
    if (search) {
      const needle = search.toLowerCase();
      entries = entries.filter((entry) => entry.name.toLowerCase().includes(needle));
    }
    entries.sort((a, b) => compareEntries(a, b, sort, direction));

    const total = entries.length;
    const page = entries.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const nextCursor =
      nextOffset < total
        ? encodeCursor({ v: 1, o: nextOffset, path, sort, direction, search } satisfies Cursor)
        : null;

    return {
      path,
      breadcrumbs: breadcrumbs(path),
      entries: page.map((entry) => this.toDirectoryEntry(entry)),
      total,
      nextCursor,
      limit,
    };
  }

  private async fetchAll(path: string): Promise<StorageEntry[]> {
    const out: StorageEntry[] = [];
    let offset = 0;
    for (let guard = 0; guard < 1000; guard += 1) {
      const page = await this.storage.list(path, {
        offset,
        limit: 200,
        sort: "name",
        direction: "asc",
      });
      out.push(...page.entries);
      offset += page.entries.length;
      if (page.entries.length === 0 || offset >= page.total) break;
      if (out.length > MAX_LIST_ENTRIES) {
        throw ApiError.validation(
          `Directory exceeds the listing cap (${MAX_LIST_ENTRIES} entries)`,
        );
      }
    }
    return out;
  }

  private toDirectoryEntry(entry: StorageEntry): DirectoryEntry {
    if (entry.type === "directory") {
      return {
        name: entry.name,
        path: entry.path,
        type: "directory",
        bytes: null,
        modifiedAt: entry.modifiedAt,
        checksum: null,
        verified: true,
      };
    }
    const stat: StorageStat = {
      path: entry.path,
      name: entry.name,
      type: "file",
      size: entry.bytes ?? 0,
      modifiedAt: entry.modifiedAt,
    };
    const checksum = this.checksums.lookup(entry.path, stat);
    return {
      name: entry.name,
      path: entry.path,
      type: "file",
      bytes: entry.bytes,
      modifiedAt: entry.modifiedAt,
      checksum: checksum ? `sha256:${checksum}` : null,
      verified: checksum !== null,
    };
  }

  async stat(path: string): Promise<StorageStat> {
    const normalized = normalizeVirtualPath(path);
    const stat = await this.storage.stat(normalized);
    return stat;
  }

  async checksum(stat: StorageStat): Promise<string> {
    if (stat.type !== "file") throw ApiError.validation("Object is not a file");
    const result = await this.checksums.ensure(stat, async () => {
      const read = await this.storage.read(stat.path);
      return read.stream;
    });
    return result.sha256;
  }

  async summary(): Promise<{
    usedBytes: number;
    totalBytes: number;
    freeBytes: number;
    categories: {
      id: string;
      name: string;
      bytes: number;
      fileCount: number;
      lastModifiedAt: string;
      verified: boolean;
    }[];
    updatedAt: string;
  }> {
    const scan = await this.scan.get();
    const capacity = await this.storage.capacity();
    const totalBytes =
      this.config.storageTotalBytes ?? capacity.totalBytes ?? 0;
    const usedBytes = scan.usedBytes;
    return {
      usedBytes,
      totalBytes,
      freeBytes: Math.max(0, totalBytes - usedBytes),
      categories: scan.categories,
      updatedAt: scan.scannedAt,
    };
  }
}
