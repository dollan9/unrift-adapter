import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  api,
  createBackupViaApi,
  startTestApp,
  waitForJob,
  type TestContext,
} from "../helpers/app.js";
import { seedStorage } from "../helpers/seed.js";
import { createTempRoot, removeTempRoot } from "../helpers/temp.js";

const KEY = (n: number) => `7c6b5a49-3d4e-4f60-8a9b-${n.toString(16).padStart(12, "0")}`;

let root: string;
let ctx: TestContext;

beforeEach(async () => {
  root = await createTempRoot();
  ctx = await startTestApp(root);
  await seedStorage(ctx, {
    "docs/a.txt": "alpha",
    "docs/b.txt": "bravo",
    "media/c.bin": Buffer.from([1, 2, 3]),
  });
});

afterEach(async () => {
  await ctx.close();
  await removeTempRoot(root);
});

async function restoreToCompletion(key: string, body: Record<string, unknown>): Promise<any> {
  const started = await api(ctx, "/api/v1/restores", { method: "POST", key, body });
  expect(started.status).toBe(202);
  return waitForJob(ctx, started.json.id);
}

describe("restores", () => {
  it("previews conflicts, restores to an isolated directory and verifies checksums", async () => {
    const backup = await createBackupViaApi(ctx, KEY(1));
    const backupId = backup.result.backupId;

    const live = join(ctx.config.localDir!, "docs", "a.txt");
    await writeFile(live, "changed");
    const future = new Date(Date.now() + 60_000);
    await utimes(live, future, future);

    const preview = await api(ctx, "/api/v1/restores/preview", {
      method: "POST",
      body: { backupId },
    });
    expect(preview.status).toBe(200);
    expect(preview.json.backupId).toBe(backupId);
    expect(preview.json.fileCount).toBe(3);
    expect(preview.json.conflicts).toContain("/docs/a.txt");

    const job = await restoreToCompletion(KEY(2), { backupId });
    expect(job.status).toBe("completed");
    expect(job.result.verified).toBe(true);
    expect(job.result.restoredFiles).toBe(3);
    expect(job.result.path).toContain(backupId);

    const restored = join(
      ctx.config.restoreDir,
      ...String(job.result.path).split("/"),
      "docs",
      "a.txt",
    );
    expect(await readFile(restored, "utf8")).toBe("alpha");
  });

  it("replays the same key for the same backup and rejects a different backup", async () => {
    const first = await createBackupViaApi(ctx, KEY(3));
    const firstId = first.result.backupId;
    const started = await api(ctx, "/api/v1/restores", {
      method: "POST",
      key: KEY(4),
      body: { backupId: firstId },
    });
    expect(started.status).toBe(202);
    const replay = await api(ctx, "/api/v1/restores", {
      method: "POST",
      key: KEY(4),
      body: { backupId: firstId },
    });
    expect(replay.status).toBe(202);
    expect(replay.json.id).toBe(started.json.id);
    await waitForJob(ctx, started.json.id);

    await seedStorage(ctx, { "docs/new.txt": "new" });
    const second = await createBackupViaApi(ctx, KEY(5));
    const conflict = await api(ctx, "/api/v1/restores", {
      method: "POST",
      key: KEY(4),
      body: { backupId: second.result.backupId },
    });
    expect(conflict.status).toBe(409);
  });

  it("refuses a non-empty target unless overwrite is explicit", async () => {
    const backup = await createBackupViaApi(ctx, KEY(6));
    const backupId = backup.result.backupId;

    const occupied = join(ctx.config.restoreDir, "occupied");
    await mkdir(occupied, { recursive: true });
    await writeFile(join(occupied, "stray.txt"), "keep me?");

    const blocked = await api(ctx, "/api/v1/restores", {
      method: "POST",
      key: KEY(7),
      body: { backupId, target: "occupied" },
    });
    expect(blocked.status).toBe(409);
    expect(blocked.json.details.target).toBe("occupied");

    const job = await restoreToCompletion(KEY(8), {
      backupId,
      target: "occupied",
      overwrite: true,
    });
    expect(job.status).toBe("completed");
    expect(job.result.path).toBe("occupied");
    expect(await readFile(join(occupied, "docs", "a.txt"), "utf8")).toBe("alpha");
    await expect(readFile(join(occupied, "stray.txt"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("validates backup ids and restore targets", async () => {
    const backup = await createBackupViaApi(ctx, KEY(9));
    expect(
      (
        await api(ctx, "/api/v1/restores", {
          method: "POST",
          key: KEY(10),
          body: {},
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(ctx, "/api/v1/restores", {
          method: "POST",
          key: KEY(11),
          body: { backupId: "bkp_20260101T000000000_00000000" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(ctx, "/api/v1/restores", {
          method: "POST",
          key: KEY(12),
          body: { backupId: backup.result.backupId, target: "../escape" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(ctx, "/api/v1/restores/preview", {
          method: "POST",
          body: { backupId: "not-a-backup" },
        })
      ).status,
    ).toBe(400);
  });
});
