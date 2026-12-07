import type { IncomingMessage } from "node:http";
import { ApiError } from "../errors.js";

const MAX_BODY_BYTES = 64 * 1024;

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw ApiError.validation("Request body is too large");
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw ApiError.validation("Request body is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw ApiError.validation("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function requireIdempotencyKey(req: IncomingMessage): string {
  const header = req.headers["idempotency-key"];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) {
    throw ApiError.validation("Idempotency-Key header is required for this request");
  }
  const trimmed = value.trim();
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(trimmed)
  ) {
    throw ApiError.validation("Idempotency-Key must be a UUID v4");
  }
  return trimmed;
}

export function optionalIdempotencyKey(req: IncomingMessage): string | null {
  const header = req.headers["idempotency-key"];
  const value = Array.isArray(header) ? header[0] : header;
  return value?.trim() || null;
}

export interface ByteRange {
  start: number;
  end?: number;
}

/** Parse a single `bytes=start-[end]` range. Multi-range requests are rejected. */
export function parseRangeHeader(value: string | undefined): ByteRange | null {
  if (!value) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(value.trim());
  if (!match) {
    throw new ApiError(416, "VALIDATION", "Only a single bytes=start-end Range is supported");
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(start) || start < 0) {
    throw ApiError.validation("Range start must be a non-negative integer");
  }
  if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) {
    throw ApiError.validation("Range end must not precede start");
  }
  return { start, end };
}
