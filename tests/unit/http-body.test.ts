import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/errors.js";
import { parseRangeHeader, requireIdempotencyKey } from "../../src/http/body.js";
import type { IncomingMessage } from "node:http";

function requestWith(headers: Record<string, string>): IncomingMessage {
  return { headers } as IncomingMessage;
}

function statusOf(run: () => unknown): number {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error.status;
    throw error;
  }
  throw new Error("Expected an ApiError");
}

describe("Range parsing", () => {
  it("accepts open-ended and closed single ranges", () => {
    expect(parseRangeHeader(undefined)).toBeNull();
    expect(parseRangeHeader("bytes=0-")).toEqual({ start: 0, end: undefined });
    expect(parseRangeHeader("bytes=2-5")).toEqual({ start: 2, end: 5 });
  });

  it("rejects multi-range, suffix and inverted ranges", () => {
    expect(statusOf(() => parseRangeHeader("bytes=0-1,4-6"))).toBe(416);
    expect(statusOf(() => parseRangeHeader("bytes=-8"))).toBe(416);
    expect(statusOf(() => parseRangeHeader("items=0-1"))).toBe(416);
    expect(statusOf(() => parseRangeHeader("bytes=5-2"))).toBe(400);
  });
});

describe("Idempotency-Key validation", () => {
  it("accepts UUID v4 values", () => {
    const key = "8f5c1a2b-3d4e-4f60-8a9b-0c1d2e3f4a5b";
    expect(requireIdempotencyKey(requestWith({ "idempotency-key": key }))).toBe(key);
  });

  it("rejects missing or non-v4 values", () => {
    expect(statusOf(() => requireIdempotencyKey(requestWith({})))).toBe(400);
    expect(
      statusOf(() =>
        requireIdempotencyKey(
          requestWith({ "idempotency-key": "8f5c1a2b-3d4e-1f60-8a9b-0c1d2e3f4a5b" }),
        ),
      ),
    ).toBe(400);
    expect(statusOf(() => requireIdempotencyKey(requestWith({ "idempotency-key": "nope" })))).toBe(
      400,
    );
  });
});
