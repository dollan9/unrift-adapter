import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  api,
  createBackupViaApi,
  startTestApp,
  waitForJob,
  type TestContext,
} from "../helpers/app.js";
import { startMockHiDrive, type MockHiDrive } from "../helpers/mock-hidrive.js";
import { createTempRoot, removeTempRoot } from "../helpers/temp.js";

const KEY = (n: number) => `2b3c4d5e-6f70-4a8b-9c0d-${n.toString(16).padStart(12, "0")}`;
const ALPHA = "hidrive alpha content";
const BINARY = Buffer.from([0, 10, 20, 30, 40, 50]);

let root: string;
let remoteDir: string;
let mock: MockHiDrive;
let ctx: TestContext;

beforeEach(async () => {
  root = await createTempRoot();
  remoteDir = join(root, "remote");
  await mkdir(join(remoteDir, "docs"), { recursive: true });
  await writeFile(join(remoteDir, "docs", "a.txt"), ALPHA);
  await writeFile(join(remoteDir, "docs", "b.bin"), BINARY);
  mock = await startMockHiDrive({ rootDir: remoteDir, rootPath: "/Unrift" });
  ctx = await startTestApp(root, {
    STORAGE_DRIVER: "hidrive",
    HIDRIVE_ACCESS_TOKEN: "mock-access-token",
    HIDRIVE_API_BASE_URL: `${mock.url}/2.1`,
    HIDRIVE_ROOT_PATH: "/Unrift",
  });
});

afterEach(async () => {
  await ctx.close();
  await mock.close();
  await removeTempRoot(root);
});

describe("HiDrive driver against the API mock", () => {
  it("reports health through /meta", async () => {
    const result = await api(ctx, "/api/v1/health");
    expect(result.status).toBe(200);
    expect(result.json.status).toBe("connected");
    expect(mock.requests.some((request) => request.pathname === "/2.1/meta")).toBe(true);
  });

  it("lists remote directories with the virtual root path", async () => {
    const rootListing = await api(ctx, "/api/v1/storage/list?path=/");
    expect(rootListing.status).toBe(200);
    expect(rootListing.json.total).toBe(1);
    expect(rootListing.json.entries[0]).toMatchObject({
      name: "docs",
      path: "/docs",
      type: "directory",
    });

    const docs = await api(ctx, "/api/v1/storage/list?path=/docs&sort=size&direction=desc");
    expect(docs.status).toBe(200);
    expect(docs.json.entries.map((entry: any) => entry.name)).toEqual(["a.txt", "b.bin"]);
    for (const entry of docs.json.entries) expect(entry.checksum).toBeNull();
  });

  it("computes SHA-256 metadata and streams ranged downloads", async () => {
    const head = await api(ctx, "/api/v1/storage/download?path=/docs/a.txt", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("x-unrift-object-size")).toBe(String(Buffer.byteLength(ALPHA)));
    expect(head.headers.get("x-checksum-sha256")).toBe(
      createHash("sha256").update(ALPHA).digest("hex"),
    );

    const ranged = await api(ctx, "/api/v1/storage/download?path=/docs/a.txt", {
      headers: { Range: "bytes=8-12" },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.text).toBe(ALPHA.slice(8, 13));
    expect(ranged.headers.get("content-range")).toBe(
      `bytes 8-12/${Buffer.byteLength(ALPHA)}`,
    );

    const full = await api(ctx, "/api/v1/storage/download?path=/docs/b.bin");
    expect(full.status).toBe(200);
    expect(Buffer.from(full.text, "binary")).toEqual(BINARY);
  });

  it("backs up and restores remote objects without touching HiDrive writes", async () => {
    const job = await createBackupViaApi(ctx, KEY(1));
    const backupId = job.result.backupId;

    const verify = await api(ctx, `/api/v1/backups/${backupId}/verify`, {
      method: "POST",
      key: KEY(2),
      body: {},
    });
    expect(verify.status).toBe(200);
    expect(verify.json.ok).toBe(true);
    expect(verify.json.scanned).toBe(2);

    const restore = await api(ctx, "/api/v1/restores", {
      method: "POST",
      key: KEY(3),
      body: { backupId },
    });
    expect(restore.status).toBe(202);
    const restored = await waitForJob(ctx, restore.json.id);
    expect(restored.status).toBe("completed");
    const restoredFile = join(
      ctx.config.restoreDir,
      ...String(restored.result.path).split("/"),
      "docs",
      "a.txt",
    );
    expect(await readFile(restoredFile, "utf8")).toBe(ALPHA);
  });

  it("only calls the HiDrive API resources the driver declares", async () => {
    await api(ctx, "/api/v1/storage/list?path=/docs");
    await api(ctx, "/api/v1/storage/download?path=/docs/a.txt", { method: "HEAD" });
    expect(mock.requests.length).toBeGreaterThan(0);
    for (const request of mock.requests) {
      expect(request.method).toBe("GET");
      expect(request.pathname).toMatch(/^\/2\.1\/(dir|meta|file)$/);
    }
  });
});
