import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Config } from "./config.js";
import { BackupManager } from "./backups/backup-manager.js";
import { PolicyStore } from "./backups/policy.js";
import { RestoreManager } from "./backups/restore-manager.js";
import { ChecksumStore } from "./checksums.js";
import { ensureDir } from "./fs-utils.js";
import { EventBus } from "./events/bus.js";
import { ApiError } from "./errors.js";
import { JobStore } from "./jobs/store.js";
import { logger } from "./logger.js";
import { OverviewService } from "./overview.js";
import { ScanService } from "./scan.js";
import { Scheduler } from "./scheduler.js";
import { StorageService } from "./storage-service.js";
import { LocalStorage } from "./storage/local.js";
import { HiDriveStorage } from "./storage/hidrive/storage.js";
import { StorageNotFoundError, type StorageProvider } from "./storage/types.js";
import { DeviceStore } from "./state/devices.js";
import { IdempotencyStore } from "./state/idempotency.js";
import { PairingManager } from "./state/pairing.js";
import { RateLimiter } from "./auth/rate-limit.js";
import { extractBearer, tokenFingerprint, tokenMatches } from "./auth/token.js";
import { Router } from "./http/router.js";
import { applyBaseHeaders, sendError, sendJson } from "./http/respond.js";
import { registerPublicRoutes, registerRoutes, type Services } from "./routes.js";

export interface ApplicationOptions {
  startScheduler?: boolean;
  fetchImpl?: typeof fetch;
}

export interface Application {
  config: Config;
  services: Services;
  server: Server;
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
}

const BASE = "/api/v1";

function clientIp(req: import("node:http").IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

export async function createApplication(
  config: Config,
  options: ApplicationOptions = {},
): Promise<Application> {
  await ensureDir(config.stateDir);
  await ensureDir(config.backupDir);
  await ensureDir(config.restoreDir);

  let storage: StorageProvider;
  if (config.storageDriver === "local") {
    const local = new LocalStorage(config.localDir!);
    await local.init();
    storage = local;
  } else {
    storage = new HiDriveStorage(config.hidrive!, config.storageTotalBytes, options.fetchImpl);
  }

  const checksums = new ChecksumStore(`${config.stateDir}/checksums.json`);
  await checksums.init();

  const jobs = new JobStore(`${config.stateDir}/jobs.json`);
  await jobs.init();

  const policy = new PolicyStore(config.stateDir);
  await policy.init();

  const idempotency = new IdempotencyStore(`${config.stateDir}/idempotency.json`);
  await idempotency.init();

  const devices = new DeviceStore(config.stateDir);
  await devices.init();

  const events = new EventBus();
  const scan = new ScanService(storage, checksums, config.maxScanFiles);
  const storageService = new StorageService(config, storage, checksums, scan);
  const backups = new BackupManager(
    config,
    storage,
    checksums,
    jobs,
    events,
    () => policy.get(),
    scan,
  );
  await backups.init();
  const restore = new RestoreManager(config, storage, backups, jobs, events);
  const scheduler = new Scheduler(
    config.stateDir,
    config.schedulerEnabled,
    backups,
    () => policy.get(),
    events,
  );
  await scheduler.init();
  const overview = new OverviewService(
    config,
    storageService,
    scan,
    backups,
    scheduler,
    () => policy.get(),
  );
  const pairing = new PairingManager(devices, events);
  const sseConnections = new Set<{ destroy: () => void }>();

  const services: Services = {
    config,
    storage,
    storageService,
    scan,
    backups,
    restore,
    jobs,
    policy,
    devices,
    pairing,
    events,
    scheduler,
    overview,
    idempotency,
    sseConnections,
  };

  const router = new Router();
  registerRoutes(router, services);
  const publicRouter = new Router();
  registerPublicRoutes(publicRouter, services);

  const tokenLimiter = new RateLimiter(config.rateLimitPerMinute);
  const ipLimiter = new RateLimiter(60);
  const failedAuthLimiter = new RateLimiter(20);

  const server = createServer(async (req, res) => {
    const started = Date.now();
    const requestId = `req_${randomUUID()}`;
    const url = new URL(req.url ?? "/", "http://adapter.local");
    applyBaseHeaders(res, config.protocolVersion);
    res.on("finish", () => {
      logger.info("request", {
        requestId,
        method: req.method,
        path: url.pathname,
        status: res.statusCode,
        ms: Date.now() - started,
      });
    });

    try {
      if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
        sendJson(res, 200, { status: "ok" });
        return;
      }

      if (!url.pathname.startsWith(`${BASE}/`) && url.pathname !== BASE) {
        throw ApiError.notFound("Endpoint not found");
      }

      const protocol = req.headers["x-unrift-protocol"];
      const protocolValue = Array.isArray(protocol) ? protocol[0] : protocol;
      if (protocolValue && protocolValue !== config.protocolVersion) {
        throw new ApiError(
          426,
          "PROTOCOL",
          `Unsupported protocol version; this backend speaks ${config.protocolVersion}`,
        );
      }

      const path = url.pathname === BASE ? "/" : url.pathname.slice(BASE.length);
      const method = req.method ?? "GET";

      const isClaim = method === "POST" && /^\/pairing\/[^/]+\/claim$/.test(path);
      if (isClaim) {
        const limit = ipLimiter.check(clientIp(req));
        if (!limit.allowed) throw ApiError.rateLimited(limit.retryAfterSeconds);
        const handled = await publicRouter.dispatch(method, path, {
          req,
          res,
          url,
          requestId,
          tokenKey: "public",
        });
        if (!handled) throw ApiError.notFound("Endpoint not found");
        return;
      }

      const token = extractBearer(req.headers.authorization);
      if (!token) throw ApiError.unauthorized();
      const key = tokenFingerprint(token);
      const tokenLimit = tokenLimiter.check(key);
      if (!tokenLimit.allowed) throw ApiError.rateLimited(tokenLimit.retryAfterSeconds);
      if (!tokenMatches(token, config.apiToken)) {
        const failures = failedAuthLimiter.check(clientIp(req));
        if (!failures.allowed) throw ApiError.rateLimited(failures.retryAfterSeconds);
        throw ApiError.unauthorized("The bearer token is not valid.");
      }

      const readOnlyAllowed =
        method === "GET" ||
        method === "HEAD" ||
        (method === "POST" && path === "/restores/preview");
      if (config.readOnly && !readOnlyAllowed) {
        throw ApiError.forbidden("The server is running in read-only mode.");
      }

      const handled = await router.dispatch(method, path, {
        req,
        res,
        url,
        requestId,
        tokenKey: key,
      });
      if (!handled) throw ApiError.notFound("Endpoint not found");
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof StorageNotFoundError) {
        sendError(res, ApiError.notFound(error.message), requestId);
      } else {
        if (!(error instanceof ApiError)) {
          logger.error("Unhandled request error", {
            requestId,
            method: req.method,
            path: url.pathname,
            reason: (error as Error).message,
          });
        }
        sendError(res, error, requestId);
      }
    }
  });

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    scheduler.stop();
    for (const connection of sseConnections) connection.destroy();
    sseConnections.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([
      jobs.close(),
      checksums.close(),
      idempotency.flush(),
    ]);
  };

  if (options.startScheduler !== false) scheduler.start();

  return {
    config,
    services,
    server,
    listen: (port?: number) =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port ?? config.port, config.bindAddress, () => {
          server.removeListener("error", reject);
          const address = server.address() as AddressInfo | null;
          resolve(address?.port ?? config.port);
        });
      }),
    close,
  };
}
