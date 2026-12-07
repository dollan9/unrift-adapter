import { describe, expect, it } from "vitest";
import { RateLimiter } from "../../src/auth/rate-limit.js";
import { extractBearer, tokenFingerprint, tokenMatches } from "../../src/auth/token.js";

describe("bearer tokens", () => {
  it("compares tokens without leaking length-dependent behaviour", () => {
    expect(tokenMatches("secret-token", "secret-token")).toBe(true);
    expect(tokenMatches("secret-token", "secret-tokeN")).toBe(false);
    expect(tokenMatches("short", "a-much-longer-token")).toBe(false);
    expect(tokenMatches("", "secret-token")).toBe(false);
    expect(tokenMatches("secret-token", "")).toBe(false);
  });

  it("extracts bearer credentials case-insensitively", () => {
    expect(extractBearer("Bearer abc123")).toBe("abc123");
    expect(extractBearer("bearer   abc123  ")).toBe("abc123");
    expect(extractBearer("Basic abc123")).toBeNull();
    expect(extractBearer(undefined)).toBeNull();
    expect(extractBearer("Bearer ")).toBeNull();
  });

  it("fingerprints tokens deterministically", () => {
    expect(tokenFingerprint("abc")).toBe(tokenFingerprint("abc"));
    expect(tokenFingerprint("abc")).not.toBe(tokenFingerprint("abd"));
    expect(tokenFingerprint("abc")).toHaveLength(16);
  });
});

describe("sliding-window rate limiter", () => {
  it("allows up to the limit and then reports a retry delay", () => {
    let now = 1_000_000;
    const limiter = new RateLimiter(2, () => now);
    expect(limiter.check("token").allowed).toBe(true);
    expect(limiter.check("token").allowed).toBe(true);
    const blocked = limiter.check("token");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(limiter.check("other").allowed).toBe(true);
  });

  it("forgets events outside the one-minute window", () => {
    let now = 1_000_000;
    const limiter = new RateLimiter(1, () => now);
    expect(limiter.check("token").allowed).toBe(true);
    expect(limiter.check("token").allowed).toBe(false);
    now += 60_001;
    expect(limiter.check("token").allowed).toBe(true);
  });
});
