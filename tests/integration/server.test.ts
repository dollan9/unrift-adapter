import { createHash } from "node:crypto";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api, startTestApp, type TestContext } from "../helpers/app.js";
import { seedStorage } from "../helpers/seed.js";
import { createTempRoot, removeTempRoot } from "../helpers/temp.js";
import { dateInZone } from "../../src/time.js";

const A = "hello unrift world";
const B = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);

let root: string;
let ctx: TestContext;

beforeEach(async () => {
  root = await createTempRoot();
  ctx = await startTestApp(root);
  await seedStorage(ctx, {
    "root1.txt": A,
    "root2.txt": B,
    "docs/a.txt": A,
    "docs/b.bin": B,
    "subdir/nested.txt": "nested",
  });
});

afterEach(async () => {
  await ctx.close();
  await removeTempRoot(root);
});

describe("health and protocol", () => {
  it("reports capabilities and protocol headers", async () => {
    const result = await api(ctx, "/api/v1/health");
    expect(result.status).toBe(200);
    expect(result.json.status).toBe("connected");
    expect(result.json.protocolVersion).toBe("1.0");
    expect(result.json.capabilities.storage).toBe(true);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("x-unrift-protocol")).toBe("1.0");
    expect(result.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves a public liveness probe without auth", async () => {
    const result = await api(ctx, "/healthz", { token: null });
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ status: "ok" });
  });

  it("rejects missing and invalid bearer tokens", async () => {
    const missing = await api(ctx, "/api/v1/health", { token: null });
    expect(missing.status).toBe(401);
    expect(missing.json.code).toBe("UNAUTHORIZED");
    expect(missing.headers.get("www-authenticate")).toContain("Bearer");

    const wrong = await api(ctx, "/api/v1/health", { token: "not-the-token" });
    expect(wrong.status).toBe(401);
  });

  it("rejects unknown protocol majors with 426", async () => {
    const result = await api(ctx, "/api/v1/health", {
      token: null,
      headers: { "X-Unrift-Protocol": "2.0" },
    });
    expect(result.status).toBe(426);
    expect(result.json.code).toBe("PROTOCOL");
  });

  it("returns 404 for unknown routes", async () => {
    const result = await api(ctx, "/nope");
    expect(result.status).toBe(404);
    expect((await api(ctx, "/api/v1/unknown")).status).toBe(404);
  });

  it("returns 405 for a known path with the wrong method", async () => {
    const result = await api(ctx, "/api/v1/health", { method: "POST", body: {} });
    expect(result.status).toBe(405);
    expect(result.json.code).toBe("PROTOCOL");
  });

  it("enforces read-only mode for mutations but allows reads and previews", async () => {
    const readOnlyRoot = await createTempRoot();
    const readOnly = await startTestApp(readOnlyRoot, { CONFIG_READ_ONLY: "true" });
    try {
      expect((await api(readOnly, "/api/v1/storage/list")).status).toBe(200);
      const blocked = await api(readOnly, "/api/v1/backups", {
        method: "POST",
        key: "8f5c1a2b-3d4e-4f60-8a9b-0c1d2e3f4a5b",
        body: { type: "manual" },
      });
      expect(blocked.status).toBe(403);
      expect(blocked.json.code).toBe("FORBIDDEN");
    } finally {
      await readOnly.close();
      await removeTempRoot(readOnlyRoot);
    }
  });

  it("rate limits per token and sets Retry-After", async () => {
    const limitedRoot = await createTempRoot();
    const limited = await startTestApp(limitedRoot, { RATE_LIMIT_PER_MINUTE: "2" });
    try {
      expect((await api(limited, "/api/v1/health")).status).toBe(200);
      expect((await api(limited, "/api/v1/health")).status).toBe(200);
      const blocked = await api(limited, "/api/v1/health");
      expect(blocked.status).toBe(429);
      expect(blocked.json.code).toBe("RATE_LIMITED");
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      await limited.close();
      await removeTempRoot(limitedRoot);
    }
  });
});

describe("storage listing", () => {
  it("sorts directories before files and paginates with an opaque cursor", async () => {
    const first = await api(ctx, "/api/v1/storage/list?path=/&limit=2");
    expect(first.status).toBe(200);
    expect(first.json.path).toBe("/");
    expect(first.json.total).toBe(4);
    expect(first.json.limit).toBe(2);
    expect(first.json.entries.map((entry: any) => entry.name)).toEqual(["docs", "subdir"]);
    expect(first.json.entries[0].type).toBe("directory");
    expect(first.json.entries[0].bytes).toBeNull();
    expect(first.json.breadcrumbs).toEqual([{ name: "Root", path: "/" }]);
    expect(first.json.nextCursor).toBeTruthy();

    const second = await api(
      ctx,
      `/api/v1/storage/list?path=/&limit=2&cursor=${encodeURIComponent(first.json.nextCursor)}`,
    );
    expect(second.status).toBe(200);
    expect(second.json.entries.map((entry: any) => entry.name)).toEqual([
      "root1.txt",
      "root2.txt",
    ]);
    expect(second.json.nextCursor).toBeNull();
  });

  it("filters by search within the current directory", async () => {
    const result = await api(ctx, "/api/v1/storage/list?path=/&search=root");
    expect(result.status).toBe(200);
    expect(result.json.total).toBe(2);
    expect(result.json.entries.map((entry: any) => entry.name).sort()).toEqual([
      "root1.txt",
      "root2.txt",
    ]);
  });

  it("sorts by size and modified time", async () => {
    const bySize = await api(ctx, "/api/v1/storage/list?path=/docs&sort=size&direction=desc");
    expect(bySize.status).toBe(200);
    expect(bySize.json.entries.map((entry: any) => entry.name)).toEqual(["a.txt", "b.bin"]);

    const byModified = await api(ctx, "/api/v1/storage/list?path=/docs&sort=modified");
    expect(byModified.status).toBe(200);
    expect(byModified.json.entries).toHaveLength(2);
  });

  it("rejects invalid cursors, limits, sort fields and traversal", async () => {
    expect((await api(ctx, "/api/v1/storage/list?cursor=not-a-cursor")).status).toBe(400);
    expect((await api(ctx, "/api/v1/storage/list?limit=0")).status).toBe(400);
    expect((await api(ctx, "/api/v1/storage/list?limit=101")).status).toBe(400);
    expect((await api(ctx, "/api/v1/storage/list?sort=owner")).status).toBe(400);
    expect((await api(ctx, "/api/v1/storage/list?direction=sideways")).status).toBe(400);
    expect(
      (await api(ctx, `/api/v1/storage/list?path=${encodeURIComponent("/../etc")}`)).status,
    ).toBe(400);
    expect((await api(ctx, "/api/v1/storage/list?path=/missing")).status).toBe(404);
  });

  it("does not expose checksums before they are computed", async () => {
    const result = await api(ctx, "/api/v1/storage/list?path=/docs");
    for (const entry of result.json.entries) {
      expect(entry.checksum).toBeNull();
      expect(entry.verified).toBe(false);
    }
  });
});

describe("downloads", () => {
  it("returns size and SHA-256 metadata on HEAD", async () => {
    const result = await api(ctx, "/api/v1/storage/download?path=/docs/a.txt", {
      method: "HEAD",
    });
    expect(result.status).toBe(200);
    expect(result.headers.get("x-unrift-object-size")).toBe(String(Buffer.byteLength(A)));
    expect(result.headers.get("x-checksum-sha256")).toBe(
      createHash("sha256").update(A).digest("hex"),
    );
    expect(result.headers.get("accept-ranges")).toBe("bytes");
  });

  it("streams the full object with a matching checksum header", async () => {
    const result = await api(ctx, "/api/v1/storage/download?path=/docs/a.txt");
    expect(result.status).toBe(200);
    expect(result.text).toBe(A);
    expect(result.headers.get("content-length")).toBe(String(Buffer.byteLength(A)));
    expect(result.headers.get("x-checksum-sha256")).toBe(
      createHash("sha256").update(A).digest("hex"),
    );
  });

  it("honours Range requests with 206 and Content-Range", async () => {
    const result = await api(ctx, "/api/v1/storage/download?path=/docs/a.txt", {
      headers: { Range: "bytes=2-6" },
    });
    expect(result.status).toBe(206);
    expect(result.text).toBe(A.slice(2, 7));
    expect(result.headers.get("content-range")).toBe(`bytes 2-6/${Buffer.byteLength(A)}`);
    expect(result.headers.get("content-length")).toBe("5");
  });

  it("resumes from an open-ended offset", async () => {
    const offset = 6;
    const result = await api(ctx, "/api/v1/storage/download?path=/docs/a.txt", {
      headers: { Range: `bytes=${offset}-` },
    });
    expect(result.status).toBe(206);
    expect(result.text).toBe(A.slice(offset));
  });

  it("rejects ranges outside the object with 416", async () => {
    const result = await api(ctx, "/api/v1/storage/download?path=/docs/a.txt", {
      headers: { Range: "bytes=1000-" },
    });
    expect(result.status).toBe(416);
    expect(result.json.code).toBe("VALIDATION");
    expect(result.headers.get("content-range")).toBe(`bytes */${Buffer.byteLength(A)}`);
  });

  it("validates the requested object", async () => {
    expect((await api(ctx, "/api/v1/storage/download")).status).toBe(400);
    expect((await api(ctx, "/api/v1/storage/download?path=/docs")).status).toBe(400);
    expect((await api(ctx, "/api/v1/storage/download?path=/docs/missing.txt")).status).toBe(404);
  });

  it("refuses symlinks that escape the storage root", async () => {
    const outside = await createTempRoot();
    await writeFile(join(outside, "secret.txt"), "top secret");
    await symlink(outside, join(ctx.config.localDir!, "escape"));
    try {
      const download = await api(ctx, "/api/v1/storage/download?path=/escape/secret.txt");
      expect(download.status).toBe(403);
      expect(download.json.code).toBe("FORBIDDEN");
      const listing = await api(ctx, "/api/v1/storage/list?path=/escape");
      expect(listing.status).toBe(403);
    } finally {
      await removeTempRoot(outside);
    }
  });

  it("populates the checksum cache for later listings", async () => {
    await api(ctx, "/api/v1/storage/download?path=/docs/b.bin", { method: "HEAD" });
    const listing = await api(ctx, "/api/v1/storage/list?path=/docs");
    const entry = listing.json.entries.find((item: any) => item.name === "b.bin");
    expect(entry.checksum).toBe(`sha256:${createHash("sha256").update(B).digest("hex")}`);
    expect(entry.verified).toBe(true);
  });
});

describe("summary and overview", () => {
  it("reports usage by category", async () => {
    const result = await api(ctx, "/api/v1/storage/summary");
    expect(result.status).toBe(200);
    const expected = Buffer.byteLength(A) * 2 + B.length * 2 + "nested".length;
    expect(result.json.usedBytes).toBe(expected);
    expect(result.json.totalBytes).toBeGreaterThan(0);
    expect(result.json.freeBytes).toBe(result.json.totalBytes - result.json.usedBytes);
    expect(result.json.categories.map((item: any) => item.name)).toContain("docs");
  });

  it("derives overview metrics only from observable data", async () => {
    const today = dateInZone(new Date(), "Europe/Stockholm");
    const result = await api(ctx, `/api/v1/overview?date=${today}`);
    expect(result.status).toBe(200);
    expect(result.json.date).toBe(today);
    expect(result.json.timezone).toBe("Europe/Stockholm");
    expect(result.json.metrics.filesAdded).toBe(5);
    expect(result.json.metrics.completed).toBe(0);
    expect(result.json.projects).toEqual([]);
    expect(result.json.agents).toEqual([]);
    expect(result.json.activity).toEqual({ verified: [], unverified: [] });
    expect(result.json.knowledge).toEqual([]);
    expect(result.json.health.connection).toBe("connected");
    expect(result.json.health.backup.lastRunAt).toBeNull();
  });

  it("rejects invalid overview dates", async () => {
    expect((await api(ctx, "/api/v1/overview?date=2026-02-30")).status).toBe(400);
    expect((await api(ctx, "/api/v1/overview?date=today")).status).toBe(400);
  });
});
