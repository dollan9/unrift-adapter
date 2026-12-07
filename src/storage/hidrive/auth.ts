import type { HiDriveConfig } from "../../config.js";

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
}

/**
 * Minimal OAuth2 refresh-token client. Access tokens are cached in memory and
 * refreshed once on a 401 by the API client. Nothing is written to disk and
 * no token material is logged.
 */
export class HiDriveTokenManager {
  private accessToken: string | null;
  private expiresAt: number;
  private refreshToken: string | null;
  private inflight: Promise<string> | null = null;

  constructor(
    private readonly config: HiDriveConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.accessToken = config.accessToken;
    this.expiresAt = config.accessToken ? Number.POSITIVE_INFINITY : 0;
    this.refreshToken = config.refreshToken;
  }

  async get(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.accessToken && this.expiresAt > this.now() + 60_000) {
      return this.accessToken;
    }
    if (!this.refreshToken) {
      if (this.accessToken) return this.accessToken;
      throw new Error("HiDrive is not configured with a refresh token");
    }
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async refresh(): Promise<string> {
    if (!this.config.clientId || !this.config.clientSecret || !this.refreshToken) {
      throw new Error("HiDrive refresh credentials are incomplete");
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: this.refreshToken,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    const response = await this.fetchImpl(this.config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`HiDrive token refresh failed (${response.status})`);
    }
    const payload = (await response.json()) as TokenResponse;
    if (typeof payload.access_token !== "string" || !payload.access_token) {
      throw new Error("HiDrive token refresh returned no access token");
    }
    const expiresIn =
      typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
        ? payload.expires_in
        : 3600;
    this.accessToken = payload.access_token;
    this.expiresAt = this.now() + expiresIn * 1000;
    if (typeof payload.refresh_token === "string" && payload.refresh_token) {
      this.refreshToken = payload.refresh_token;
    }
    return payload.access_token;
  }
}
