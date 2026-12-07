import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api, createBackupViaApi, startTestApp, waitForJob, type TestContext } from "../helpers/app.js";
import { seedStorage } from "../helpers/seed.js";
import { createTempRoot, removeTempRoot } from "../helpers/temp.js";
import { manifestChecksum, type BackupManifest } from "../../src/backups/manifest.js";

const KEY = (n: number) => `8f5c1a2b-3d4e-4f60-8a9b-${n.toString(16).padStart(12, "0")}`;

let root: string;
let ctx: TestContext;

beforeEach(async () => {
  root = await createTempRoot();
  ctx = await startTestApp(root);
  await seedStorage(ctx, {
    "docs/a.txt": "alpha",
    "docs/b.txt": "bravo",
    "media/c.bin": Buffer.from([9, 8, 7, 6]),
  });
});

afterEach(async () => {
  await ctx.close();
  await removeTempRoot(root);
});

describe("backups", () => {
  it("creates an archive, exposes a durable job and lists the result", async () => {
    const job = await createBackupViaApi(ctx, KEY(1));
    expect(job.status).toBe("completed");
    expect(job.kind).toBe("backup");
    expect(job.result.backupId).toMatch(/^bkp_/);

    const list = await api(ctx, "/api/v1/backups");
    expect(list.status).toBe(200);
    expect(list.json.total).toBe(1);
    const item = list.json.items[0];
    expect(item.id).toBe(job.result.backupId);
    expect(item.type).toBe("manual");
    expect(item.status).toBe("completed");
    expect(item.fileCount).toBe(3);
    expect(item.bytes).toBe(5 + 5 + 4);
    expect(item.integrity).toBe("verified");
    expect(item.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);

    const single = await api(ctx, `/api/v1/backups/${item.id}`);
    expect(single.status).toBe(200);
    expect(single.json.id).toBe(item.id);

    expect((await api(ctx, "/api/v1/backups/bkp_20260101T000000000_00000000")).status).toBe(404);
    expect((await api(ctx, "/api/v1/backups/not-a-backup-id")).status).toBe(400);
  });

  it("replays an Idempotency-Key and rejects a different body", async () => {
    const first = await api(ctx, "/api/v1/backups", {
      method: "POST",
      key: KEY(2),
      body: { type: "manual" },
    });
    expect(first.status).toBe(202);
    const replay = await api(ctx, "/api/v1/backups", {
      method: "POST",
      key: KEY(2),
      body: { type: "manual" },
    });
    expect(replay.status).toBe(202);
    expect(replay.json.id).toBe(first.json.id);
    const conflict = await api(ctx, "/api/v1/backups", {
      method: "POST",
      key: KEY(2),
      body: { type: "scheduled" },
    });
    expect(conflict.status).toBe(409);
    await waitForJob(ctx, first.json.id);
  });

  it("requires a valid UUID v4 Idempotency-Key", async () => {
    const missing = await api(ctx, "/api/v1/backups", { method: "POST", body: {} });
    expect(missing.status).toBe(400);
  });

  it("verifies an archive and detects corruption", async () => {
    const job = await createBackupViaApi(ctx, KEY(3));
    const id = job.result.backupId;

    const ok = await api(ctx, `/api/v1/backups/${id}/verify`, {
      method: "POST",
      key: KEY(4),
      body: {},
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ ok: true, scanned: 3, mismatches: 0, manifestOk: true });

    const archived = join(ctx.config.backupDir, id, "data", "docs", "a.txt");
    await writeFile(archived, "tampered");

    const broken = await api(ctx, `/api/v1/backups/${id}/verify`, {
      method: "POST",
      key: KEY(5),
      body: {},
    });
    expect(broken.status).toBe(409);
    expect(broken.json.ok).toBe(false);
    expect(broken.json.findings.length).toBeGreaterThan(0);

    const list = await api(ctx, "/api/v1/backups");
    expect(list.json.items[0].integrity).toBe("unverified");
  });

  it("ignores a backup directory whose manifest checksum is invalid", async () => {
    const job = await createBackupViaApi(ctx, KEY(6));
    const id = job.result.backupId;
    const manifestPath = join(ctx.config.backupDir, id, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as BackupManifest;
    await writeFile(manifestPath, JSON.stringify({ ...manifest, totalBytes: 1 }));
    const list = await api(ctx, "/api/v1/backups");
    expect(list.status).toBe(200);
    expect(list.json.total).toBe(0);
  });

  it("runs an integrity check against the newest archive and live storage", async () => {
    const job = await createBackupViaApi(ctx, KEY(7));
    const backupId = job.result.backupId;

    const started = await api(ctx, "/api/v1/integrity-checks", {
      method: "POST",
      key: KEY(8),
      body: {},
    });
    expect(started.status).toBe(202);
    const clean = await waitForJob(ctx, started.json.id);
    expect(clean.status).toBe("completed");
    expect(clean.result.backupId).toBe(backupId);
    expect(clean.result.scanned).toBe(3);
    expect(clean.result.mismatches).toBe(0);

    const live = join(ctx.config.localDir!, "docs", "a.txt");
    await writeFile(live, "ALPHA");
    await new Promise((resolve) => setTimeout(resolve, 20));

    const second = await api(ctx, "/api/v1/integrity-checks", {
      method: "POST",
      key: KEY(9),
      body: {},
    });
    const dirty = await waitForJob(ctx, second.json.id);
    expect(dirty.status).toBe("completed");
    expect(dirty.result.mismatches).toBeGreaterThan(0);
    expect(dirty.result.findings.some((finding: any) => finding.issue === "live-sha256-mismatch")).toBe(
      true,
    );
  });

  it("applies age and keepLast retention when a new backup completes", async () => {
    const first = await createBackupViaApi(ctx, KEY(10));
    const firstId = first.result.backupId;

    const manifestPath = join(ctx.config.backupDir, firstId, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as BackupManifest;
    const aged = { ...manifest, createdAt: "2020-01-01T00:00:00.000Z", checksum: "" };
    aged.checksum = manifestChecksum(aged);
    await writeFile(manifestPath, JSON.stringify(aged));

    const patched = await api(ctx, "/api/v1/backup-policy", {
      method: "PATCH",
      key: KEY(11),
      headers: { "If-Match": '"1"' },
      body: { keepLast: 1 },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.version).toBe(2);

    await createBackupViaApi(ctx, KEY(12));
    const list = await api(ctx, "/api/v1/backups");
    expect(list.json.total).toBe(1);
    expect(list.json.items[0].id).not.toBe(firstId);
  });
});
