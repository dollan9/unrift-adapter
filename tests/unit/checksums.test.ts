import { Readable } from "node:stream";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChecksumStore } from "../../src/checksums.js";
import { createHash } from "node:crypto";
import { createTempRoot, removeTempRoot } from "../helpers/temp.js";

const CONTENT = Buffer.from("hello unrift adapter\n");

describe("ChecksumStore", () => {
  let root: string;
  let path: string;
  let store: ChecksumStore;

  beforeEach(async () => {
    root = await createTempRoot();
    path = join(root, "checksums.json");
    store = new ChecksumStore(path);
    await store.init();
  });

  afterEach(async () => {
    await store.close().catch(() => undefined);
    await removeTempRoot(root);
  });

  it("hashes a stream and caches by size and mtime", async () => {
    const stat = {
      path: "/docs/a.txt",
      name: "a.txt",
      type: "file" as const,
      size: CONTENT.length,
      modifiedAt: "2026-12-07T10:00:00.000Z",
    };
    const result = await store.ensure(stat, async () => Readable.from([CONTENT]));
    expect(result.sha256).toBe(createHash("sha256").update(CONTENT).digest("hex"));
    expect(result.bytes).toBe(CONTENT.length);
    expect(store.lookup(stat.path, stat)).toBe(result.sha256);
  });

  it("invalidates on size or mtime changes and rejects unknown stat sizes", () => {
    store.record("/docs/a.txt", CONTENT.length, "2026-12-07T10:00:00.000Z", "abc");
    expect(
      store.lookup("/docs/a.txt", {
        path: "/docs/a.txt",
        name: "a.txt",
        type: "file",
        size: CONTENT.length,
        modifiedAt: "2026-12-07T10:00:00.000Z",
      }),
    ).toBe("abc");
    expect(
      store.lookup("/docs/a.txt", {
        path: "/docs/a.txt",
        name: "a.txt",
        type: "file",
        size: CONTENT.length + 1,
        modifiedAt: "2026-12-07T10:00:00.000Z",
      }),
    ).toBeNull();
    expect(
      store.lookup("/docs/a.txt", {
        path: "/docs/a.txt",
        name: "a.txt",
        type: "file",
        size: CONTENT.length,
        modifiedAt: "2026-12-07T11:00:00.000Z",
      }),
    ).toBeNull();
    expect(
      store.lookup("/docs/a.txt", {
        path: "/docs/a.txt",
        name: "a.txt",
        type: "file",
        size: null,
        modifiedAt: "2026-12-07T10:00:00.000Z",
      }),
    ).toBeNull();
  });

  it("persists entries across instances", async () => {
    store.record("/docs/a.txt", CONTENT.length, "2026-12-07T10:00:00.000Z", "deadbeef");
    await store.flush();
    const reopened = new ChecksumStore(path);
    await reopened.init();
    expect(
      reopened.lookup("/docs/a.txt", {
        path: "/docs/a.txt",
        name: "a.txt",
        type: "file",
        size: CONTENT.length,
        modifiedAt: "2026-12-07T10:00:00.000Z",
      }),
    ).toBe("deadbeef");
    await reopened.close();
  });
});
