import type { Readable } from "node:stream";

export type StorageEntryType = "file" | "directory";

export interface StorageEntry {
  name: string;
  path: string;
  type: StorageEntryType;
  bytes: number | null;
  modifiedAt: string;
  checksum: string | null;
}

export interface StorageListing {
  path: string;
  entries: StorageEntry[];
  total: number;
}

export type StorageSort = "name" | "size" | "modified";
export type SortDirection = "asc" | "desc";

export interface ListOptions {
  offset: number;
  limit: number;
  sort: StorageSort;
  direction: SortDirection;
}

export interface StorageStat {
  path: string;
  name: string;
  type: StorageEntryType;
  size: number | null;
  modifiedAt: string;
}

export interface RangeOptions {
  start: number;
  end?: number;
}

export interface ReadResult {
  stream: Readable;
  /** Full object size, independent of the requested range. */
  size: number;
  /** Bytes covered by this response. */
  contentLength: number;
  contentRange: string | null;
}

export interface Capacity {
  /** Used bytes when the provider can report it; null otherwise. */
  usedBytes: number | null;
  /** Total bytes when known; null otherwise. */
  totalBytes: number | null;
}

/**
 * Storage is read-only for the protocol. Backups are written to the local
 * backup directory, restores to the local restore directory.
 */
export interface StorageProvider {
  readonly kind: "hidrive" | "local";
  readonly label: string;
  list(path: string, options: ListOptions): Promise<StorageListing>;
  stat(path: string): Promise<StorageStat>;
  read(path: string, range?: RangeOptions): Promise<ReadResult>;
  capacity(): Promise<Capacity>;
  health(): Promise<boolean>;
}

export class StorageNotFoundError extends Error {
  constructor(message = "Object not found") {
    super(message);
    this.name = "StorageNotFoundError";
  }
}

export function compareEntries(
  a: StorageEntry,
  b: StorageEntry,
  sort: StorageSort,
  direction: SortDirection,
): number {
  const sign = direction === "asc" ? 1 : -1;
  if (sort === "name") {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name, "en", { sensitivity: "base" }) * sign;
  }
  const aValue =
    sort === "size" ? (a.bytes ?? -1) : Date.parse(a.modifiedAt) || 0;
  const bValue =
    sort === "size" ? (b.bytes ?? -1) : Date.parse(b.modifiedAt) || 0;
  if (aValue !== bValue) return (aValue - bValue) * sign;
  return a.name.localeCompare(b.name, "en", { sensitivity: "base" }) * sign;
}
