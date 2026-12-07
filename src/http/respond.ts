import type { ServerResponse } from "node:http";
import { ApiError } from "../errors.js";

export function applyBaseHeaders(res: ServerResponse, protocolVersion = "1.0"): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Unrift-Protocol", protocolVersion);
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string | number> = {},
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(payload));
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.end(payload);
}

export function sendError(res: ServerResponse, error: unknown, requestId: string): void {
  let apiError: ApiError;
  if (error instanceof ApiError) {
    apiError = error;
  } else {
    apiError = ApiError.internal();
  }
  const body: Record<string, unknown> = {
    error: apiError.message,
    code: apiError.code,
  };
  if (apiError.details !== undefined) body.details = apiError.details;
  body.requestId = requestId;

  const headers: Record<string, string | number> = {};
  if (apiError.status === 401) headers["WWW-Authenticate"] = 'Bearer realm="unrift"';
  if (apiError.status === 429) {
    const retryAfter =
      typeof (apiError.details as { retryAfterSeconds?: unknown })?.retryAfterSeconds === "number"
        ? (apiError.details as { retryAfterSeconds: number }).retryAfterSeconds
        : 60;
    headers["Retry-After"] = String(Math.max(1, Math.ceil(retryAfter)));
  }
  sendJson(res, apiError.status, body, headers);
}

export function sendNoContent(res: ServerResponse): void {
  res.statusCode = 204;
  res.end();
}
