import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/errors.js";
import {
  manifestChecksum,
  sealManifest,
  verifyManifestChecksum,
  type BackupManifest,
} from "../../src/backups/manifest.js";
import { validatePolicyUpdate, defaultPolicy } from "../../src/backups/policy.js";

function sampleManifest(): BackupManifest {
  return {
    schema: 1,
    id: "bkp_20261207T030000000_abcdef12",
    createdAt: "2026-12-07T03:00:00.000Z",
    type: "manual",
    source: "local",
    files: [
      {
        path: "/docs/a.txt",
        bytes: 5,
        sha256: "a".repeat(64),
        modifiedAt: "2026-12-07T02:00:00.000Z",
      },
    ],
    totalBytes: 5,
    fileCount: 1,
    integrity: "verified",
    checksum: "",
  };
}

describe("backup manifest", () => {
  it("seals and verifies a manifest", () => {
    const sealed = sealManifest(sampleManifest());
    expect(sealed.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(verifyManifestChecksum(sealed)).toBe(true);
    expect(manifestChecksum(sealed)).toBe(sealed.checksum);
  });

  it("detects any change to sealed content", () => {
    const sealed = sealManifest(sampleManifest());
    expect(verifyManifestChecksum({ ...sealed, totalBytes: 6 })).toBe(false);
    expect(
      verifyManifestChecksum({
        ...sealed,
        files: [{ ...sealed.files[0]!, sha256: "b".repeat(64) }],
      }),
    ).toBe(false);
  });
});

describe("backup policy validation", () => {
  it("accepts a subset of valid fields", () => {
    expect(validatePolicyUpdate({ frequency: "weekly" })).toEqual({ frequency: "weekly" });
    expect(validatePolicyUpdate({ retentionDays: 1, keepLast: 100, alertThresholdPct: 99 })).toEqual(
      { retentionDays: 1, keepLast: 100, alertThresholdPct: 99 },
    );
  });

  it("rejects out-of-range and unsupported values", () => {
    const invalid = [
      { retentionDays: 0 },
      { retentionDays: 366 },
      { keepLast: 0 },
      { keepLast: 101 },
      { alertThresholdPct: 49 },
      { alertThresholdPct: 100 },
      { frequency: "monthly" },
      {},
    ];
    for (const input of invalid) {
      expect(() => validatePolicyUpdate(input)).toThrow(ApiError);
    }
  });

  it("ships a valid default policy", () => {
    const policy = defaultPolicy();
    expect(policy.version).toBe(1);
    expect(policy.frequency).toBe("daily");
    expect(Number.isFinite(Date.parse(policy.updatedAt))).toBe(true);
  });
});
