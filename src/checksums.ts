import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { atomicWriteJson } from "./fs-utils.js";
import type { StorageStat } from "./storage/types.js";

interface ChecksumRecord {
  size: number;
  mtime: string;
  sha256: string;
  recordedAt: string;
}

interface ChecksumFile {
  version: 1;
  entries: Record<string, ChecksumRecord>;
}

const MAX_ENTRIES = 100_000;

export async function hashReadable(
  stream: Readable,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = async function* (source: AsyncIterable<Buffer | string>) {
    for await (const chunk of source) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      hash.update(buffer);
      bytes += buffer.length;
      yield buffer;
    }
  };
  await pipeline(stream, meter);
  return { sha256: hash.digest("hex"), bytes };
}

/**
 * Persistent SHA-256 cache. HiDrive does not expose SHA-256 through its object
 * API, so hashes are computed by reading the object once and cached by
 * (path, size, mtime). A changed size or mtime invalidates the record.
 */
export class ChecksumStore {
  private entries: Record<string, ChecksumRecord> = {};
  private loaded = false;
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  private flushPromise: Promise<void> | null = null;

  constructor(private readonly path: string) {}

  async init(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await readFile(this.path, "utf8");
      const parsed = JSON.parse(raw) as ChecksumFile;
      if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === "object") {
        this.entries = parsed.entries;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Cannot read checksum cache: ${(error as Error).message}`);
      }
    }
    this.loaded = true;
  }

  lookup(path: string, stat: StorageStat): string | null {
    const record = this.entries[path];
    if (!record) return null;
    if (stat.size === null || record.size !== stat.size) return null;
    if (record.mtime !== stat.modifiedAt) return null;
    return record.sha256;
  }

  hasVerified(path: string, stat: StorageStat): boolean {
    return this.lookup(path, stat) !== null;
  }

  async ensure(
    stat: StorageStat,
    open: () => Promise<Readable>,
  ): Promise<{ sha256: string; bytes: number }> {
    const cached = this.lookup(stat.path, stat);
    if (cached) return { sha256: cached, bytes: stat.size ?? 0 };
    const result = await hashReadable(await open());
    await this.record(stat.path, result.bytes, stat.modifiedAt, result.sha256);
    return result;
  }

  async record(path: string, size: number, mtime: string, sha256: string): Promise<void> {
    this.entries[path] = {
      size,
      mtime,
      sha256,
      recordedAt: new Date().toISOString(),
    };
    this.dirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, 1000);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    if (this.flushPromise) {
      await this.flushPromise;
      if (!this.dirty) return;
    }
    const keys = Object.keys(this.entries);
    if (keys.length > MAX_ENTRIES) {
      keys
        .sort(
          (a, b) =>
            Date.parse(this.entries[a]!.recordedAt) - Date.parse(this.entries[b]!.recordedAt),
        )
        .slice(0, keys.length - MAX_ENTRIES)
        .forEach((key) => delete this.entries[key]);
    }
    this.dirty = false;
    const snapshot: ChecksumFile = { version: 1, entries: this.entries };
    this.flushPromise = atomicWriteJson(this.path, snapshot).finally(() => {
      this.flushPromise = null;
    });
    await this.flushPromise;
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}
