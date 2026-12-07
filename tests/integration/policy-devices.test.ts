import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api, startTestApp, type TestContext } from "../helpers/app.js";
import { seedStorage } from "../helpers/seed.js";
import { createTempRoot, removeTempRoot } from "../helpers/temp.js";

const KEY = (n: number) => `5a4b3c2d-1e2f-4a6b-9c8d-${n.toString(16).padStart(12, "0")}`;

let root: string;
let ctx: TestContext;

beforeEach(async () => {
  root = await createTempRoot();
  ctx = await startTestApp(root);
  await seedStorage(ctx, { "docs/a.txt": "alpha" });
});

afterEach(async () => {
  await ctx.close();
  await removeTempRoot(root);
});

describe("backup policy", () => {
  it("returns defaults with a version", async () => {
    const result = await api(ctx, "/api/v1/backup-policy");
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({
      frequency: "daily",
      retentionDays: 30,
      keepLast: 14,
      alertThresholdPct: 85,
      version: 1,
    });
  });

  it("requires If-Match and rejects stale versions", async () => {
    const missing = await api(ctx, "/api/v1/backup-policy", {
      method: "PATCH",
      key: KEY(1),
      body: { retentionDays: 14 },
    });
    expect(missing.status).toBe(400);

    const stale = await api(ctx, "/api/v1/backup-policy", {
      method: "PATCH",
      key: KEY(2),
      headers: { "If-Match": '"99"' },
      body: { retentionDays: 14 },
    });
    expect(stale.status).toBe(409);
    expect(stale.json.details.currentVersion).toBe(1);
  });

  it("increments the version and persists the update", async () => {
    const updated = await api(ctx, "/api/v1/backup-policy", {
      method: "PATCH",
      key: KEY(3),
      headers: { "If-Match": '"1"' },
      body: { retentionDays: 14, frequency: "weekly" },
    });
    expect(updated.status).toBe(200);
    expect(updated.json).toMatchObject({ retentionDays: 14, frequency: "weekly", version: 2 });

    const current = await api(ctx, "/api/v1/backup-policy");
    expect(current.json.version).toBe(2);
    expect(current.json.keepLast).toBe(14);
  });

  it("replays an Idempotency-Key without applying the update twice", async () => {
    const body = { keepLast: 7 };
    const first = await api(ctx, "/api/v1/backup-policy", {
      method: "PATCH",
      key: KEY(4),
      headers: { "If-Match": '"1"' },
      body,
    });
    expect(first.json.version).toBe(2);
    const replay = await api(ctx, "/api/v1/backup-policy", {
      method: "PATCH",
      key: KEY(4),
      headers: { "If-Match": '"1"' },
      body,
    });
    expect(replay.status).toBe(200);
    expect(replay.json.version).toBe(2);
    expect((await api(ctx, "/api/v1/backup-policy")).json.version).toBe(2);

    const conflict = await api(ctx, "/api/v1/backup-policy", {
      method: "PATCH",
      key: KEY(4),
      headers: { "If-Match": '"1"' },
      body: { keepLast: 8 },
    });
    expect(conflict.status).toBe(409);
  });

  it("validates ranges", async () => {
    const result = await api(ctx, "/api/v1/backup-policy", {
      method: "PATCH",
      key: KEY(5),
      headers: { "If-Match": '"1"' },
      body: { retentionDays: 0 },
    });
    expect(result.status).toBe(400);
  });
});

describe("pairing and devices", () => {
  async function createPairing(key: string): Promise<any> {
    const created = await api(ctx, "/api/v1/pairing", { method: "POST", key, body: {} });
    expect(created.status).toBe(201);
    return created.json;
  }

  it("creates a single-use pairing session with a short expiry", async () => {
    const session = await createPairing(KEY(6));
    expect(session.id).toMatch(/^pair_/);
    expect(session.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(session.status).toBe("waiting");
    expect(session.device).toBeNull();
    const ttl = Date.parse(session.expiresAt) - Date.parse(session.createdAt);
    expect(ttl).toBe(10 * 60 * 1000);

    const polled = await api(ctx, `/api/v1/pairing/${session.id}`);
    expect(polled.status).toBe(200);
    expect(polled.json.status).toBe("waiting");
  });

  it("claims with the code, registers a device and refuses reuse", async () => {
    const session = await createPairing(KEY(7));

    const wrong = await api(ctx, `/api/v1/pairing/${session.id}/claim`, {
      method: "POST",
      token: null,
      body: { code: "AAAA-AAAA" },
    });
    expect(wrong.status).toBe(403);

    const claimed = await api(ctx, `/api/v1/pairing/${session.id}/claim`, {
      method: "POST",
      token: null,
      body: { code: session.code, name: "Studio Mac", kind: "desktop", platform: "macOS 15.2" },
    });
    expect(claimed.status).toBe(200);
    expect(claimed.json.status).toBe("claimed");
    expect(claimed.json.device).toMatchObject({
      name: "Studio Mac",
      kind: "desktop",
      status: "online",
    });

    const devices = await api(ctx, "/api/v1/devices");
    expect(devices.status).toBe(200);
    expect(devices.json).toHaveLength(1);
    expect(devices.json[0].id).toBe(claimed.json.device.id);

    const reused = await api(ctx, `/api/v1/pairing/${session.id}/claim`, {
      method: "POST",
      token: null,
      body: { code: session.code },
    });
    expect(reused.status).toBe(409);

    const confirmed = await api(ctx, `/api/v1/pairing/${session.id}`);
    expect(confirmed.json.status).toBe("claimed");
  });

  it("cancels a waiting session and is a no-op afterwards", async () => {
    const session = await createPairing(KEY(8));
    const cancelled = await api(ctx, `/api/v1/pairing/${session.id}`, {
      method: "DELETE",
      key: KEY(9),
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.status).toBe("cancelled");

    const again = await api(ctx, `/api/v1/pairing/${session.id}`, {
      method: "DELETE",
      key: KEY(10),
    });
    expect(again.json.status).toBe("cancelled");

    const claim = await api(ctx, `/api/v1/pairing/${session.id}/claim`, {
      method: "POST",
      token: null,
      body: { code: session.code },
    });
    expect(claim.status).toBe(409);
  });

  it("revokes idempotently and preserves history", async () => {
    const session = await createPairing(KEY(11));
    const claimed = await api(ctx, `/api/v1/pairing/${session.id}/claim`, {
      method: "POST",
      token: null,
      body: { code: session.code, name: "Server", kind: "server" },
    });
    const deviceId = claimed.json.device.id;

    const revoked = await api(ctx, `/api/v1/devices/${deviceId}/revoke`, {
      method: "POST",
      key: KEY(12),
      body: {},
    });
    expect(revoked.status).toBe(200);
    expect(revoked.json.status).toBe("revoked");

    const again = await api(ctx, `/api/v1/devices/${deviceId}/revoke`, {
      method: "POST",
      key: KEY(13),
      body: {},
    });
    expect(again.status).toBe(200);
    expect(again.json.status).toBe("revoked");
    expect((await api(ctx, "/api/v1/devices")).json).toHaveLength(1);

    const unknown = await api(ctx, "/api/v1/devices/dev_missing/revoke", {
      method: "POST",
      key: KEY(14),
      body: {},
    });
    expect(unknown.status).toBe(404);
  });

  it("returns 404 for unknown pairing sessions", async () => {
    expect((await api(ctx, "/api/v1/pairing/pair_missing")).status).toBe(404);
    expect(
      (
        await api(ctx, "/api/v1/pairing/pair_missing/claim", {
          method: "POST",
          token: null,
          body: { code: "AAAA-AAAA" },
        })
      ).status,
    ).toBe(404);
  });
});
