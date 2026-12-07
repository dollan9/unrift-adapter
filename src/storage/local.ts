import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat, statfs } from "node:fs/promises";
import { basename, join } from "node:path";
import { ensureDir } from "../fs-utils.js";
import { ApiError } from "../errors.js";
import { normalizeVirtualPath, resolveWithin, virtualSegments } from "../paths.js";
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
} from "./types.js";

/**
 * Local filesystem storage used for development and integration tests.
 * It doubles as the mock target for the HiDrive test server.
 */
export class LocalStorage implements StorageProvider {
  readonly kind = "local" as const;
  readonly label = "local";
  private realRoot: string | null = null;

  constructor(readonly root: string) {}

  async init(): Promise<void> {
    await ensureDir(this.root);
  }

  private resolve(path: string): string {
    const normalized = normalizeVirtualPath(path);
    const segments = virtualSegments(normalized);
    const target = resolveWithin(this.root, segments.join("/"));
    return target;
  }

  /**
   * Reject paths that escape through an intermediate symlink. Listing hides
   * symlinks, but a direct request could otherwise traverse one.
   */
  private async assertContained(target: string): Promise<void> {
    if (!this.realRoot) this.realRoot = await realpath(this.root);
    let resolved: string;
    try {
      resolved = await realpath(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new StorageNotFoundError("Object not found");
      }
      throw error;
    }
    const prefix = this.realRoot.endsWith("/") ? this.realRoot : `${this.realRoot}/`;
    if (resolved !== this.realRoot && !resolved.startsWith(prefix)) {
      throw ApiError.forbidden("Symbolic links are not exposed through the adapter");
    }
  }

  async list(path: string, options: ListOptions): Promise<StorageListing> {
    const normalized = normalizeVirtualPath(path);
    const dir = this.resolve(normalized);
    await this.assertContained(dir);
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new StorageNotFoundError("Directory not found");
      }
      throw error;
    }

    const entries: StorageEntry[] = [];
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const absolute = join(dir, dirent.name);
      let info;
      try {
        info = await lstat(absolute);
      } catch {
        continue;
      }
      if (!info.isDirectory() && !info.isFile()) continue;
      entries.push({
        name: dirent.name,
        path: normalized === "/" ? `/${dirent.name}` : `${normalized}/${dirent.name}`,
        type: info.isDirectory() ? "directory" : "file",
        bytes: info.isDirectory() ? null : info.size,
        modifiedAt: info.mtime.toISOString(),
        checksum: null,
      });
    }

    entries.sort((a, b) => compareEntries(a, b, options.sort, options.direction));
    const total = entries.length;
    return {
      path: normalized,
      total,
      entries: entries.slice(options.offset, options.offset + options.limit),
    };
  }

  async stat(path: string): Promise<StorageStat> {
    const normalized = normalizeVirtualPath(path);
    const target = this.resolve(normalized);
    await this.assertContained(target);
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new StorageNotFoundError("Object not found");
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw ApiError.forbidden("Symbolic links are not exposed through the adapter");
    }
    if (!info.isDirectory() && !info.isFile()) {
      throw ApiError.notFound("Object not found");
    }
    return {
      path: normalized,
      name: basename(normalized) || "",
      type: info.isDirectory() ? "directory" : "file",
      size: info.isDirectory() ? null : info.size,
      modifiedAt: info.mtime.toISOString(),
    };
  }

  async read(path: string, range?: RangeOptions): Promise<ReadResult> {
    const normalized = normalizeVirtualPath(path);
    const target = this.resolve(normalized);
    await this.assertContained(target);
    const info = await stat(target);
    if (!info.isFile()) throw ApiError.validation("Object is not a file");

    const size = info.size;
    if (range) {
      if (range.start >= size) {
        throw new RangeNotSatisfiable(size);
      }
      const end = range.end === undefined ? size - 1 : Math.min(range.end, size - 1);
      return {
        stream: createReadStream(target, { start: range.start, end }),
        size,
        contentLength: end - range.start + 1,
        contentRange: `bytes ${range.start}-${end}/${size}`,
      };
    }
    return {
      stream: createReadStream(target),
      size,
      contentLength: size,
      contentRange: null,
    };
  }

  async capacity(): Promise<Capacity> {
    try {
      const fs = await statfs(this.root);
      const total = fs.blocks * fs.bsize;
      const free = fs.bavail * fs.bsize;
      return { totalBytes: total, usedBytes: total - free };
    } catch {
      return { totalBytes: null, usedBytes: null };
    }
  }

  async health(): Promise<boolean> {
    try {
      await stat(this.root);
      return true;
    } catch {
      return false;
    }
  }
}

export class RangeNotSatisfiable extends Error {
  constructor(readonly size: number) {
    super(`Range starts beyond object size ${size}`);
    this.name = "RangeNotSatisfiable";
  }
}
