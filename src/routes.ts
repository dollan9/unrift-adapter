import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type { Config } from "./config.js";
import type { BackupManager } from "./backups/backup-manager.js";
import { isBackupType, type BackupType } from "./backups/manifest.js";
import { validatePolicyUpdate, type PolicyStore } from "./backups/policy.js";
import type { RestoreManager } from "./backups/restore-manager.js";
import { ApiError } from "./errors.js";
import { sseFrame, type EventBus } from "./events/bus.js";
import {
  optionalIdempotencyKey,
  parseRangeHeader,
  readJsonBody,
  requireIdempotencyKey,
} from "./http/body.js";
import type { RequestContext, Router } from "./http/router.js";
import { sendJson } from "./http/respond.js";
import type { JobStore } from "./jobs/store.js";
import type { OverviewService } from "./overview.js";
import type { PairingManager } from "./state/pairing.js";
import type { DeviceStore } from "./state/devices.js";
import type { IdempotencyStore } from "./state/idempotency.js";
import { isValidDateString } from "./time.js";
import type { StorageService } from "./storage-service.js";
import type { StorageProvider } from "./storage/types.js";
import type { ScanService } from "./scan.js";
import type { Scheduler } from "./scheduler.js";
import { RangeNotSatisfiable } from "./storage/local.js";

export interface Services {
  config: Config;
  storage: StorageProvider;
  storageService: StorageService;
  scan: ScanService;
  backups: BackupManager;
  restore: RestoreManager;
  jobs: JobStore;
  policy: PolicyStore;
  devices: DeviceStore;
  pairing: PairingManager;
  events: EventBus;
  scheduler: Scheduler;
  overview: OverviewService;
  idempotency: IdempotencyStore;
  sseConnections: Set<{ destroy: () => void }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(",")}}`;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) {
    throw ApiError.validation(`${key} is required`);
  }
  return value.trim();
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw ApiError.validation(`${key} must be a string`);
  return value.trim();
}

function parseLimit(value: string | null, fallback: number, max: number): number {
  if (value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw ApiError.validation(`limit must be an integer between 1 and ${max}`);
  }
  return parsed;
}

export function registerRoutes(router: Router, services: Services): void {
  const { config, storageService, backups, restore, jobs, policy, devices, pairing, events } =
    services;

  router.get("/health", async (ctx) => {
    const healthy = await services.storage.health().catch(() => false);
    sendJson(ctx.res, 200, {
      status: healthy ? "connected" : "degraded",
      protocolVersion: config.protocolVersion,
      capabilities: {
        overview: true,
        storage: true,
        explorer: true,
        downloads: true,
        backups: true,
        restore: true,
        integrity: true,
        pairing: true,
        devices: true,
        policy: true,
        events: true,
      },
    });
  });

  router.get("/overview", async (ctx) => {
    const date = ctx.url.searchParams.get("date") || services.overview.today();
    if (!isValidDateString(date)) {
      throw ApiError.validation("date must be a valid YYYY-MM-DD value");
    }
    sendJson(ctx.res, 200, await services.overview.get(date));
  });

  router.get("/storage/summary", async (ctx) => {
    sendJson(ctx.res, 200, await storageService.summary());
  });

  router.get("/storage/list", async (ctx) => {
    const path = ctx.url.searchParams.get("path") ?? "/";
    const listing = await storageService.list({
      path,
      cursor: ctx.url.searchParams.get("cursor"),
      limit: parseLimit(ctx.url.searchParams.get("limit"), 25, 100),
      search: ctx.url.searchParams.get("search") ?? undefined,
      sort: (ctx.url.searchParams.get("sort") as "name" | "size" | "modified" | null) ?? undefined,
      direction: (ctx.url.searchParams.get("direction") as "asc" | "desc" | null) ?? undefined,
    });
    sendJson(ctx.res, 200, listing);
  });

  const downloadHead = async (ctx: RequestContext) => {
    const path = ctx.url.searchParams.get("path");
    if (!path) throw ApiError.validation("path is required");
    const stat = await storageService.stat(path);
    if (stat.type !== "file") throw ApiError.validation("path must point to a file");
    const checksum = await storageService.checksum(stat);
    ctx.res.statusCode = 200;
    ctx.res.setHeader("x-unrift-object-size", String(stat.size ?? 0));
    ctx.res.setHeader("x-checksum-sha256", checksum);
    ctx.res.setHeader("Accept-Ranges", "bytes");
    ctx.res.setHeader("Content-Length", "0");
    ctx.res.end();
  };
  router.head("/storage/download", downloadHead);

  router.get("/storage/download", async (ctx) => {
    const path = ctx.url.searchParams.get("path");
    if (!path) throw ApiError.validation("path is required");
    const stat = await storageService.stat(path);
    if (stat.type !== "file") throw ApiError.validation("path must point to a file");
    const checksum = await storageService.checksum(stat);
    const range = parseRangeHeader(ctx.req.headers.range);
    let read;
    try {
      read = await services.storage.read(path, range ?? undefined);
    } catch (error) {
      if (error instanceof RangeNotSatisfiable) {
        ctx.res.statusCode = 416;
        ctx.res.setHeader("Content-Range", `bytes */${error.size}`);
        throw new ApiError(416, "VALIDATION", "Range is outside the object size");
      }
      throw error;
    }

    ctx.res.statusCode = range ? 206 : 200;
    ctx.res.setHeader("Content-Type", "application/octet-stream");
    ctx.res.setHeader("Content-Length", String(read.contentLength));
    ctx.res.setHeader("Accept-Ranges", "bytes");
    ctx.res.setHeader("x-unrift-object-size", String(read.size));
    ctx.res.setHeader("x-checksum-sha256", checksum);
    if (read.contentRange) ctx.res.setHeader("Content-Range", read.contentRange);

    const fullHash = range ? null : createHash("sha256");
    const hashTransform = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        fullHash?.update(chunk);
        this.push(chunk);
        callback();
      },
      flush(callback) {
        if (fullHash && fullHash.digest("hex") !== checksum) {
          callback(new Error("Download checksum mismatch"));
          return;
        }
        callback();
      },
    });
    try {
      await pipeline(read.stream, hashTransform, ctx.res);
    } catch {
      ctx.res.destroy();
    }
  });

  router.get("/backups", async (ctx) => {
    const limit = parseLimit(ctx.url.searchParams.get("limit"), 10, 100);
    const sort = ctx.url.searchParams.get("sort") ?? "created";
    const direction = ctx.url.searchParams.get("direction") ?? "desc";
    if (!["created", "size", "files", "status", "integrity"].includes(sort)) {
      throw ApiError.validation("sort must be created, size, files, status or integrity");
    }
    if (!["asc", "desc"].includes(direction)) {
      throw ApiError.validation("direction must be asc or desc");
    }
    let offset = 0;
    const cursor = ctx.url.searchParams.get("cursor");
    if (cursor) {
      try {
        const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
          v: number;
          o: number;
          sort: string;
          direction: string;
        };
        if (
          parsed.v !== 1 ||
          !Number.isInteger(parsed.o) ||
          parsed.o < 0 ||
          parsed.sort !== sort ||
          parsed.direction !== direction
        ) {
          throw new Error("mismatch");
        }
        offset = parsed.o;
      } catch {
        throw ApiError.validation("Invalid cursor");
      }
    }
    const items = await backups.list();
    const key: Record<string, (item: (typeof items)[number]) => number | string> = {
      created: (item) => Date.parse(item.createdAt),
      size: (item) => item.bytes,
      files: (item) => item.fileCount,
      status: (item) => item.status,
      integrity: (item) => item.integrity,
    };
    const sign = direction === "asc" ? 1 : -1;
    items.sort((a, b) => {
      const aValue = key[sort]!(a);
      const bValue = key[sort]!(b);
      if (aValue === bValue) return Date.parse(b.createdAt) - Date.parse(a.createdAt);
      return aValue > bValue ? sign : -sign;
    });
    const page = items.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const nextCursor =
      nextOffset < items.length
        ? Buffer.from(
            JSON.stringify({ v: 1, o: nextOffset, sort, direction }),
            "utf8",
          ).toString("base64url")
        : null;
    sendJson(ctx.res, 200, { items: page, total: items.length, nextCursor });
  });

  // Extension endpoints used by the CLI/scheduler surface. The panel never
  // calls POST /backups, but manual backups are part of the operating contract.
  router.post("/backups", async (ctx) => {
    const key = requireIdempotencyKey(ctx.req);
    const body = await readJsonBody(ctx.req);
    const type = (body.type ?? "manual") as BackupType;
    if (!isBackupType(type)) throw ApiError.validation("type must be scheduled, manual or pre-restore");
    const print = fingerprint({ type });
    const existing = services.idempotency.reserve(key, print);
    if (existing) {
      if (existing.status === null) throw ApiError.conflict("This request is still in progress");
      sendJson(ctx.res, existing.status, existing.body);
      return;
    }
    if (backups.isRunning) {
      services.idempotency.complete(key, 409, { error: "A backup is already running", code: "CONFLICT" });
      throw ApiError.conflict("A backup is already running");
    }
    let jobId: string;
    try {
      ({ jobId } = await backups.start(type));
    } catch (error) {
      services.idempotency.release(key);
      throw error;
    }
    const job = jobs.get(jobId);
    services.idempotency.complete(key, 202, job);
    sendJson(ctx.res, 202, job);
  });

  router.get("/backups/:id", async (ctx) => {
    const item = await backups.get(ctx.params.id!);
    if (!item) throw ApiError.notFound("Backup not found");
    sendJson(ctx.res, 200, item);
  });

  router.post("/backups/:id/verify", async (ctx) => {
    requireIdempotencyKey(ctx.req);
    const report = await backups.verify(ctx.params.id!);
    sendJson(ctx.res, report.ok ? 200 : 409, report);
  });

  router.get("/jobs/:id", async (ctx) => {
    const job = jobs.get(ctx.params.id!);
    if (!job) throw ApiError.notFound("Job not found");
    sendJson(ctx.res, 200, job);
  });

  router.post("/integrity-checks", async (ctx) => {
    const key = requireIdempotencyKey(ctx.req);
    await readJsonBody(ctx.req);
    const print = fingerprint({ kind: "integrity" });
    const existing = services.idempotency.reserve(key, print);
    if (existing) {
      if (existing.status === null) throw ApiError.conflict("This request is still in progress");
      sendJson(ctx.res, existing.status, existing.body);
      return;
    }
    const job = jobs.create<unknown>("integrity");
    services.idempotency.complete(key, 202, job);
    void (async () => {
      jobs.update(job.id, { status: "running", progress: 1 });
      try {
        const result = await backups.integrityCheck((percent) => {
          jobs.update(job.id, { status: "running", progress: Math.min(99, percent) });
        });
        jobs.update(job.id, { status: "completed", progress: 100, result });
        events.publish("integrity.completed", {
          mismatches: result.mismatches,
          backupId: result.backupId,
        });
      } catch (error) {
        jobs.update(job.id, {
          status: "failed",
          progress: 100,
          error: error instanceof ApiError ? error.message : "Integrity check failed",
        });
      }
    })();
    sendJson(ctx.res, 202, job);
  });

  router.post("/restores/preview", async (ctx) => {
    const body = await readJsonBody(ctx.req);
    const backupId = requiredString(body, "backupId");
    sendJson(ctx.res, 200, await restore.preview(backupId));
  });

  router.post("/restores", async (ctx) => {
    const key = requireIdempotencyKey(ctx.req);
    const body = await readJsonBody(ctx.req);
    const backupId = requiredString(body, "backupId");
    const target = optionalString(body, "target");
    const overwrite = body.overwrite === true;
    const print = fingerprint({ backupId });
    const existing = services.idempotency.reserve(key, print);
    if (existing) {
      if (existing.status === null) throw ApiError.conflict("This request is still in progress");
      sendJson(ctx.res, existing.status, existing.body);
      return;
    }
    let jobId: string;
    try {
      ({ jobId } = await restore.start(backupId, { target, overwrite }));
    } catch (error) {
      services.idempotency.release(key);
      throw error;
    }
    const job = jobs.get(jobId);
    services.idempotency.complete(key, 202, job);
    sendJson(ctx.res, 202, job);
  });

  router.get("/backup-policy", async (ctx) => {
    sendJson(ctx.res, 200, policy.get());
  });

  router.patch("/backup-policy", async (ctx) => {
    const key = requireIdempotencyKey(ctx.req);
    const body = await readJsonBody(ctx.req);
    const update = validatePolicyUpdate(body);
    const ifMatch = ctx.req.headers["if-match"];
    const ifMatchValue = Array.isArray(ifMatch) ? ifMatch[0] : ifMatch;
    const print = fingerprint({ update, ifMatch: ifMatchValue ?? null });
    const existing = services.idempotency.reserve(key, print);
    if (existing) {
      if (existing.status === null) throw ApiError.conflict("This request is still in progress");
      sendJson(ctx.res, existing.status, existing.body);
      return;
    }
    let updated;
    try {
      const version = policy.parseIfMatch(ifMatchValue);
      updated = await policy.update(version, update);
    } catch (error) {
      services.idempotency.release(key);
      throw error;
    }
    services.idempotency.complete(key, 200, updated);
    sendJson(ctx.res, 200, updated);
  });

  router.get("/devices", async (ctx) => {
    sendJson(ctx.res, 200, devices.list());
  });

  router.post("/devices/:id/revoke", async (ctx) => {
    const key = requireIdempotencyKey(ctx.req);
    await readJsonBody(ctx.req);
    const id = ctx.params.id!;
    const print = fingerprint({ revoke: id });
    const existing = services.idempotency.reserve(key, print);
    if (existing) {
      if (existing.status === null) throw ApiError.conflict("This request is still in progress");
      sendJson(ctx.res, existing.status, existing.body);
      return;
    }
    let device;
    try {
      device = await devices.revoke(id);
    } catch (error) {
      services.idempotency.release(key);
      throw error;
    }
    services.idempotency.complete(key, 200, device);
    sendJson(ctx.res, 200, device);
  });

  router.post("/pairing", async (ctx) => {
    const key = requireIdempotencyKey(ctx.req);
    await readJsonBody(ctx.req);
    const print = fingerprint({ pairing: "create" });
    const existing = services.idempotency.reserve(key, print);
    if (existing) {
      if (existing.status === null) throw ApiError.conflict("This request is still in progress");
      sendJson(ctx.res, existing.status, existing.body);
      return;
    }
    const session = pairing.create();
    services.idempotency.complete(key, 201, session);
    sendJson(ctx.res, 201, session);
  });

  router.get("/pairing/:id", async (ctx) => {
    sendJson(ctx.res, 200, pairing.get(ctx.params.id!));
  });

  router.delete("/pairing/:id", async (ctx) => {
    const key = requireIdempotencyKey(ctx.req);
    const id = ctx.params.id!;
    const print = fingerprint({ pairing: "cancel", id });
    const existing = services.idempotency.reserve(key, print);
    if (existing) {
      if (existing.status === null) throw ApiError.conflict("This request is still in progress");
      sendJson(ctx.res, existing.status, existing.body);
      return;
    }
    let session;
    try {
      session = pairing.cancel(id);
    } catch (error) {
      services.idempotency.release(key);
      throw error;
    }
    services.idempotency.complete(key, 200, session);
    sendJson(ctx.res, 200, session);
  });

  router.get("/events", async (ctx) => {
    const res = ctx.res;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");
    const lastEventId = ctx.req.headers["last-event-id"];
    const cursor = Array.isArray(lastEventId) ? lastEventId[0] : lastEventId;
    for (const event of events.replayAfter(cursor ?? null)) {
      res.write(sseFrame(event));
    }
    const unsubscribe = events.subscribe((event) => {
      res.write(sseFrame(event));
    });
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(sseFrame(events.heartbeat()));
    }, 20_000);
    heartbeat.unref?.();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      unsubscribe();
      services.sseConnections.delete(res);
    };
    services.sseConnections.add(res);
    ctx.req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  });
}

/**
 * Pairing claim is intentionally reachable without the panel bearer token:
 * the single-use pairing code is the credential. Rate-limited per client IP.
 */
export function registerPublicRoutes(router: Router, services: Services): void {
  router.post("/pairing/:id/claim", async (ctx) => {
    const key = optionalIdempotencyKey(ctx.req);
    if (key && !UUID.test(key)) throw ApiError.validation("Idempotency-Key must be a UUID v4");
    const body = await readJsonBody(ctx.req);
    const code = requiredString(body, "code");
    const kindValue = body.kind;
    if (kindValue !== undefined && typeof kindValue !== "string") {
      throw ApiError.validation("kind must be a string");
    }
    const { session } = await services.pairing.claim(ctx.params.id!, {
      code,
      name: optionalString(body, "name"),
      kind: kindValue as never,
      platform: optionalString(body, "platform"),
      version: optionalString(body, "version"),
    });
    sendJson(ctx.res, 200, session);
  });
}
