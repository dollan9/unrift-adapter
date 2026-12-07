import { createReadStream } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join } from "node:path";

export interface MockHiDrive {
  url: string;
  rootPath: string;
  rootDir: string;
  requests: { method: string; pathname: string; query: string }[];
  close: () => Promise<void>;
}

interface Entry {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
  mtime: string;
}

const API_PREFIX = "/2.1";

/**
 * Minimal HiDrive API 2.1 mock backed by a local directory. Implements the
 * three resources the adapter driver uses: /dir, /meta and /file (with Range).
 */
export async function startMockHiDrive(options: {
  rootDir: string;
  rootPath?: string;
  accessToken?: string;
}): Promise<MockHiDrive> {
  const rootPath = options.rootPath ?? "/Unrift";
  const accessToken = options.accessToken ?? "mock-access-token";
  const requests: MockHiDrive["requests"] = [];

  function localFor(remote: string): string | null {
    if (remote !== rootPath && !remote.startsWith(`${rootPath}/`)) return null;
    const relative = remote === rootPath ? "" : remote.slice(rootPath.length + 1);
    const segments = relative.split("/").filter(Boolean);
    if (segments.some((segment) => segment === ".." || segment.includes("\0"))) return null;
    return join(options.rootDir, ...segments);
  }

  async function entryFor(local: string, remote: string): Promise<Entry> {
    const info = await lstat(local);
    const type = info.isDirectory() ? "dir" : "file";
    return {
      name: basename(local),
      path: remote,
      type,
      size: type === "dir" ? 0 : info.size,
      mtime: info.mtime.toISOString(),
    };
  }

  function sendJson(response: import("node:http").ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    response.statusCode = status;
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Content-Length", Buffer.byteLength(payload));
    response.end(payload);
  }

  function notFound(response: import("node:http").ServerResponse): void {
    sendJson(response, 404, { code: 404, msg: "Not found" });
  }

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    requests.push({ method: req.method ?? "GET", pathname: url.pathname, query: url.search });
    try {
      if (req.headers.authorization !== `Bearer ${accessToken}`) {
        sendJson(res, 401, { code: 401, msg: "Unauthorized" });
        return;
      }
      if (!url.pathname.startsWith(`${API_PREFIX}/`)) {
        notFound(res);
        return;
      }
      const resource = url.pathname.slice(API_PREFIX.length + 1);
      const remote = url.searchParams.get("path") ?? "";
      const local = localFor(remote);
      if (!local) {
        notFound(res);
        return;
      }

      if (resource === "dir") {
        let info;
        try {
          info = await stat(local);
        } catch {
          notFound(res);
          return;
        }
        if (!info.isDirectory()) {
          notFound(res);
          return;
        }
        const dirents = await readdir(local, { withFileTypes: true });
        const entries: Entry[] = [];
        for (const dirent of dirents) {
          if (dirent.isSymbolicLink()) continue;
          const childLocal = join(local, dirent.name);
          const childRemote = remote === "/" ? `/${dirent.name}` : `${remote}/${dirent.name}`;
          entries.push(await entryFor(childLocal, childRemote));
        }
        const sort = url.searchParams.get("sort") ?? "name";
        const descending = sort.startsWith("-");
        const field = descending ? sort.slice(1) : sort;
        const sign = descending ? -1 : 1;
        entries.sort((a, b) => {
          if (field === "name" && a.type !== b.type) return a.type === "dir" ? -1 : 1;
          if (field === "size") return (a.size - b.size) * sign;
          if (field === "mtime") return (Date.parse(a.mtime) - Date.parse(b.mtime)) * sign;
          return a.name.localeCompare(b.name, "en", { sensitivity: "base" }) * sign;
        });
        const limitParam = url.searchParams.get("limit");
        let offset = 0;
        let limit = entries.length;
        if (limitParam) {
          const [rawOffset, rawLimit] = limitParam.split(",");
          offset = Number(rawOffset ?? 0);
          limit = rawLimit === undefined ? entries.length : Number(rawLimit);
        }
        const page = entries.slice(offset, offset + limit);
        sendJson(res, 200, { members: page, nmembers: entries.length });
        return;
      }

      if (resource === "meta") {
        let entry: Entry;
        try {
          entry = await entryFor(local, remote);
        } catch {
          notFound(res);
          return;
        }
        sendJson(res, 200, entry);
        return;
      }

      if (resource === "file") {
        let info;
        try {
          info = await stat(local);
        } catch {
          notFound(res);
          return;
        }
        if (!info.isFile()) {
          notFound(res);
          return;
        }
        const range = req.headers.range;
        if (range) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (!match) {
            res.statusCode = 416;
            res.end();
            return;
          }
          const start = Number(match[1]);
          const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
          if (start >= info.size) {
            res.statusCode = 416;
            res.setHeader("Content-Range", `bytes */${info.size}`);
            res.end();
            return;
          }
          res.statusCode = 206;
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
          res.setHeader("Content-Length", String(end - start + 1));
          res.setHeader("Accept-Ranges", "bytes");
          createReadStream(local, { start, end }).pipe(res);
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", String(info.size));
        res.setHeader("Accept-Ranges", "bytes");
        createReadStream(local).pipe(res);
        return;
      }

      notFound(res);
    } catch {
      if (!res.headersSent) sendJson(res, 500, { code: 500, msg: "Mock failure" });
      else res.destroy();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    rootPath,
    rootDir: options.rootDir,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
