import { ApiError } from "./errors.js";

/**
 * Unrift storage paths are virtual, always absolute, slash-separated and
 * independent of the backing provider. `/` is the data root.
 */
export function normalizeVirtualPath(input: string, label = "path"): string {
  if (input.includes("\0")) throw ApiError.validation(`${label} contains a NUL byte`);
  if (input.includes("\\")) throw ApiError.validation(`${label} must use forward slashes`);
  const withLeading = input.startsWith("/") ? input : `/${input}`;
  const segments: string[] = [];
  for (const segment of withLeading.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      throw ApiError.validation(`${label} may not contain '..' segments`);
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`.replace(/\/+$/, "") || "/";
}

export function virtualSegments(path: string): string[] {
  const normalized = normalizeVirtualPath(path);
  return normalized === "/" ? [] : normalized.slice(1).split("/");
}

export function joinVirtual(...parts: string[]): string {
  const combined = parts
    .flatMap((part) => part.split("/"))
    .filter((part) => part && part !== ".");
  return `/${combined.join("/")}`;
}

export function parentVirtual(path: string): string {
  const segments = virtualSegments(path);
  segments.pop();
  return segments.length ? `/${segments.join("/")}` : "/";
}

export function breadcrumbs(path: string): { name: string; path: string }[] {
  const segments = virtualSegments(path);
  const crumbs = [{ name: "Root", path: "/" }];
  let current = "";
  for (const segment of segments) {
    current += `/${segment}`;
    crumbs.push({ name: segment, path: current });
  }
  return crumbs;
}

/** Relative backup path (no leading slash) with traversal rejected. */
export function toRelativeBackupPath(path: string): string {
  const segments = virtualSegments(path);
  if (segments.length === 0) throw ApiError.validation("A file path is required");
  return segments.join("/");
}

/** Resolve a relative path under a local root, refusing escapes. */
export function resolveWithin(root: string, relative: string): string {
  const resolvedRoot = root.endsWith("/") ? root : `${root}/`;
  const target = new URL(
    relative
      .split("/")
      .filter(Boolean)
      .map((segment) => encodeURIComponent(segment))
      .join("/"),
    `file://${resolvedRoot}`,
  );
  const decoded = decodeURIComponent(target.pathname);
  if (!decoded.startsWith(resolvedRoot)) {
    throw ApiError.validation("Path escapes the configured storage root");
  }
  return decoded;
}

export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor<T>(cursor: string): T {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as T;
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    return parsed;
  } catch {
    throw ApiError.validation("Invalid cursor");
  }
}
