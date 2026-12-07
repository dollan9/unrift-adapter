import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/errors.js";
import {
  breadcrumbs,
  normalizeVirtualPath,
  resolveWithin,
  toRelativeBackupPath,
} from "../../src/paths.js";

function statusOf(run: () => unknown): number {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error.status;
    throw error;
  }
  throw new Error("Expected an ApiError");
}

describe("virtual paths", () => {
  it("normalizes relative and redundant segments", () => {
    expect(normalizeVirtualPath("")).toBe("/");
    expect(normalizeVirtualPath("/")).toBe("/");
    expect(normalizeVirtualPath("a/b")).toBe("/a/b");
    expect(normalizeVirtualPath("/a/./b/")).toBe("/a/b");
    expect(normalizeVirtualPath("//a//b")).toBe("/a/b");
  });

  it("rejects traversal, backslashes and NUL bytes", () => {
    expect(statusOf(() => normalizeVirtualPath("/a/../b"))).toBe(400);
    expect(statusOf(() => normalizeVirtualPath(".."))).toBe(400);
    expect(statusOf(() => normalizeVirtualPath("a\\b"))).toBe(400);
    expect(statusOf(() => normalizeVirtualPath("a\0b"))).toBe(400);
  });

  it("builds breadcrumbs", () => {
    expect(breadcrumbs("/projects/alpha")).toEqual([
      { name: "Root", path: "/" },
      { name: "projects", path: "/projects" },
      { name: "alpha", path: "/projects/alpha" },
    ]);
  });

  it("derives relative archive paths", () => {
    expect(toRelativeBackupPath("/projects/alpha/file.txt")).toBe("projects/alpha/file.txt");
    expect(() => toRelativeBackupPath("/")).toThrow(ApiError);
  });
});

describe("resolveWithin", () => {
  const root = "/tmp/unrift-root";

  it("resolves nested paths under the root", () => {
    expect(resolveWithin(root, "a/b.txt")).toBe("/tmp/unrift-root/a/b.txt");
    expect(resolveWithin(root, "")).toBe("/tmp/unrift-root/");
  });

  it("refuses escapes", () => {
    expect(statusOf(() => resolveWithin(root, "../outside"))).toBe(400);
  });
});
