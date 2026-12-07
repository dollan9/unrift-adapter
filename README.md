# Unrift Adapter

Reference backend for the **Unrift Adapter Protocol v1.0**. It exposes a
read-only view of a HiDrive (or local) data tree, durable backups, verified
restores, backup policy, devices/pairing and Server-Sent Events, so Unrift Cloud
can connect to a live instance without manual data entry.

- Protocol: <https://github.com/dollan9/unrift-cloud/blob/main/docs/adapter-protocol.md>
- Runtime: Node.js 20+ (developed and tested on Node 22), TypeScript, zero
  runtime npm dependencies
- Storage drivers: **HiDrive API 2.1** and a **local filesystem** driver used by
  tests and local development
- Repository: <https://github.com/dollan9/unrift-adapter>

The server is intentionally a single-node service. It never writes to the
upstream storage; backups and restores live on the adapter host.

## Architecture

```text
Unrift Cloud (panel)
        │  HTTPS + Bearer UNRIFT_API_TOKEN
        ▼
┌─────────────────────────────────────────────────────────┐
│ unrift-adapter (Node http)                              │
│                                                         │
│  auth (constant-time token, rate limits)                │
│  router  /api/v1/*                                      │
│    ├─ overview ─ scan cache ─┐                          │
│    ├─ storage list/stat/download ─ storage provider ────┼──► HiDrive API
│    ├─ backups ──── backup manager ─────┐                │     (/dir /meta /file)
│    ├─ integrity / restore ─────────────┤                │
│    ├─ policy / devices / pairing       │                │
│    └─ events (SSE)                     │                │
│                                        ▼                │
│                       BACKUP_DIR (archives + manifests) │
│                       RESTORE_DIR (isolated restores)   │
│                       STATE_DIR  (jobs, policy,         │
│                                   devices, checksums,   │
│                                   idempotency)          │
└─────────────────────────────────────────────────────────┘
```

- **Storage abstraction** (`src/storage/types.ts`): virtual absolute Unix paths
  rooted at `/`; `HiDriveStorage` maps them under `HIDRIVE_ROOT_PATH`, while
  `LocalStorage` maps them under `LOCAL_STORAGE_DIR`. Symlinks are hidden and
  rejected, including intermediate-symlink escapes.
- **Checksums**: HiDrive does not expose SHA-256 through its object API, so the
  adapter hashes objects by streaming them once and caches the result by
  `(path, size, mtime)` in `STATE_DIR/checksums.json`. The first `HEAD
  /storage/download` for a large object therefore reads the object once.
  `GET /storage/download` re-hashes a full download while streaming and aborts
  the connection if the bytes do not match the advertised checksum.
- **Backups** are stored on the adapter host (`BACKUP_DIR`), not in HiDrive.
  Each archive is `<BACKUP_DIR>/<id>/manifest.json` plus
  `<BACKUP_DIR>/<id>/data/...`. Files are copied into a `.tmp-<id>` staging
  directory, hashed while copying, optionally re-read, and the archive is
  renamed into place only after the sealed manifest has been written
  atomically. The manifest checksum is `sha256:<hex>` over the manifest JSON
  without the `checksum` field.
- **Retention** removes archives that are both older than `retentionDays` and
  outside the newest `keepLast` entries, after each successful backup.
- **Restores** always write below `RESTORE_DIR`. The default target is
  `<RESTORE_DIR>/<backupId>-<jobId>`. A non-empty target is refused unless the
  request explicitly sets `overwrite: true`, in which case the target is
  removed first. Every restored file is hashed during copy, read back, and
  re-verified in a final pass. Only one restore runs at a time.
- **Idempotency** is persisted in `STATE_DIR/idempotency.json` (7-day TTL).
  Replaying a key with the same request fingerprint returns the stored
  response; a different fingerprint returns `409 CONFLICT`. Failed operations
  release the claim so the key can be retried.
- **Jobs** are persisted in `STATE_DIR/jobs.json`; jobs interrupted by a restart
  are marked failed on startup.
- **Scheduler** runs one tick every 30 s, makes at most one backup at a time,
  and derives its interval from the policy (`hourly | daily | weekly`). It
  attempts an immediate first backup and never tight-loops on failure.
- **Pairing** sessions live in memory for 10 minutes. The code is generated once
  per session, stored only as a SHA-256 hash for comparison, never logged, and
  usable once. A restart cancels in-flight sessions.

## Protocol coverage

All endpoints below are under `/api/v1`.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/health` | `connected`/`degraded`, capabilities |
| GET | `/overview?date=YYYY-MM-DD` | metrics from observable storage/backup data only; `completed` counts completed backups that day; project/agent/activity/knowledge feeds are empty because the adapter has no source for them |
| GET | `/storage/summary` | usage, categories, capacity |
| GET | `/storage/list` | cursor pagination, search, sort, dirs-first by name |
| HEAD | `/storage/download` | `x-unrift-object-size`, `x-checksum-sha256` |
| GET | `/storage/download` | Range/resume, 206, SHA-256 verification for full reads |
| GET | `/backups` | cursor pagination and server-side sort |
| POST | `/integrity-checks` | async job comparing newest archive with live storage |
| GET | `/jobs/:id` | durable job polling |
| POST | `/restores/preview` | conflicts against newer live objects |
| POST | `/restores` | async, idempotent, isolated target |
| GET/PATCH | `/backup-policy` | versioned; PATCH needs `If-Match` + idempotency key |
| GET | `/devices` | device history |
| POST | `/devices/:id/revoke` | idempotent |
| POST | `/pairing` | 10-minute single-use session |
| GET/DELETE | `/pairing/:id` | poll / cancel |
| GET | `/events` | SSE with `Last-Event-ID` replay and 20 s heartbeats |

Additive extensions (safe for the panel, which ignores them):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/healthz` (outside `/api/v1`) | unauthenticated liveness probe for Docker/systemd |
| POST | `/backups` | manual/scheduled backup job for CLI and automation |
| GET | `/backups/:id` | single archive |
| POST | `/backups/:id/verify` | re-hash an archive and write `verification.json` |
| POST | `/pairing/:id/claim` | device-side claim using the pairing code; no bearer token, rate-limited per IP |

The restore result also carries a `path` field (relative to `RESTORE_DIR`) so
operators can find the restored tree. The protocol ignores unknown fields.

## Configuration

Configuration is environment-only. See `.env.example`.

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `BIND_ADDRESS` | `0.0.0.0` | bind address |
| `UNRIFT_API_TOKEN` | — | required, at least 16 chars; generate with `openssl rand -hex 32` |
| `UNRIFT_PROTOCOL_VERSION` | `1.0` | only 1.0 is supported |
| `UNRIFT_TIMEZONE` | `Europe/Stockholm` | IANA zone for overview day boundaries |
| `RATE_LIMIT_PER_MINUTE` | `600` | sliding window per token |
| `CONFIG_READ_ONLY` | `false` | allow only GET/HEAD and restore preview |
| `STORAGE_DRIVER` | `hidrive` | `hidrive` or `local` |
| `HIDRIVE_CLIENT_ID` / `HIDRIVE_CLIENT_SECRET` | — | OAuth2 app credentials |
| `HIDRIVE_REFRESH_TOKEN` | — | long-lived refresh token |
| `HIDRIVE_TOKEN_FILE` | — | alternative to the refresh-token variable; must be mode 600 |
| `HIDRIVE_ACCESS_TOKEN` | — | test-only static token, no refresh |
| `HIDRIVE_API_BASE_URL` | `https://api.hidrive.strato.com/2.1` | override for mocks |
| `HIDRIVE_TOKEN_URL` | `https://my.hidrive.com/oauth2/token` | OAuth2 endpoint |
| `HIDRIVE_ROOT_PATH` | `/Unrift` | folder inside HiDrive holding the data tree |
| `STORAGE_TOTAL_BYTES` | — | required for a meaningful free-space ratio |
| `LOCAL_STORAGE_DIR` | — | required when `STORAGE_DRIVER=local` |
| `STATE_DIR` | `.unrift/state` | jobs, policy, devices, checksums, idempotency |
| `BACKUP_DIR` | `.unrift/backups` | archive storage on the adapter host |
| `RESTORE_DIR` | `.unrift/restore` | isolated restore targets |
| `SCHEDULER_ENABLED` | `true` | scheduled backups |
| `BACKUP_CONCURRENCY` | `2` | parallel copy workers, clamped to 1–8 |
| `MAX_SCAN_FILES` | `50000` | cap for scans and backups |
| `VERIFY_BACKUPS_AFTER_WRITE` | `true` | re-read each written archive file |

`STATE_DIR`, `BACKUP_DIR` and `RESTORE_DIR` must resolve to three distinct
absolute paths.

### Obtain a HiDrive refresh token

Use the same OAuth2 app and redirect URI as Unrift Cloud, then exchange the
authorization code once:

```bash
curl -sS https://my.hidrive.com/oauth2/token \
  -d grant_type=authorization_code \
  -d code="$CODE" \
  -d client_id="$HIDRIVE_CLIENT_ID" \
  -d client_secret="$HIDRIVE_CLIENT_SECRET" \
  -d redirect_uri="$HIDRIVE_REDIRECT_URI"
```

Store the refresh token either in the environment or, preferably, in a
root-owned file referenced by `HIDRIVE_TOKEN_FILE`:

```bash
install -m 600 -o unrift -g unrift /dev/stdin /etc/unrift-adapter/hidrive-token <<<"$REFRESH_TOKEN"
```

## Running

```bash
npm ci
npm run build
UNRIFT_API_TOKEN="$(openssl rand -hex 32)" \
STATE_DIR=/var/lib/unrift-adapter/state \
BACKUP_DIR=/var/lib/unrift-adapter/backups \
RESTORE_DIR=/var/lib/unrift-adapter/restore \
STORAGE_DRIVER=local LOCAL_STORAGE_DIR=/srv/unrift-data \
node dist/src/server.js
```

Development with hot reload:

```bash
cp .env.example .env   # fill in values
npm install
npm run dev
```

Health checks:

```bash
curl -fsS http://127.0.0.1:8787/healthz
curl -fsS -H "Authorization: Bearer $UNRIFT_API_TOKEN" \
  http://127.0.0.1:8787/api/v1/health
```

### Docker on Strato

```bash
cp .env.example .env
# edit .env: token, HiDrive credentials, absolute paths not needed inside /var/lib
docker compose up -d --build
docker compose logs -f unrift-adapter
```

The compose file runs the container read-only with all capabilities dropped,
persists `/var/lib/unrift-adapter` in a named volume and relies on the
Dockerfile `HEALTHCHECK`. Put TLS in front of it (Caddy, nginx or the Strato
reverse proxy); the adapter speaks plain HTTP.

### systemd on a Strato VPS

```ini
# /etc/systemd/system/unrift-adapter.service
[Unit]
Description=Unrift adapter
After=network-online.target
Wants=network-online.target

[Service]
User=unrift
Group=unrift
WorkingDirectory=/opt/unrift-adapter
EnvironmentFile=/etc/unrift-adapter.env
ExecStart=/usr/bin/node /opt/unrift-adapter/dist/src/server.js
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/unrift-adapter

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd --system --home /opt/unrift-adapter --shell /usr/sbin/nologin unrift
sudo mkdir -p /opt/unrift-adapter /var/lib/unrift-adapter/{state,backups,restore}
sudo chown -R unrift:unrift /opt/unrift-adapter /var/lib/unrift-adapter
sudo -u unrift npm ci --prefix /opt/unrift-adapter
sudo -u unrift npm run build --prefix /opt/unrift-adapter
sudo systemctl daemon-reload
sudo systemctl enable --now unrift-adapter
```

TLS is expected from a reverse proxy. Keep `/api/v1` intact when proxying;
there is no path prefix configuration.

## Connecting Unrift Cloud

On the panel side only three values are needed:

```bash
UNRIFT_ADAPTER=http
UNRIFT_BASE_URL=https://unrift.example.com
UNRIFT_API_TOKEN=<the same token>
UNRIFT_API_VERSION=v1
```

The panel appends `/api/v1` itself. No panel code changes are required.

## CLI

```bash
npm run backup -- manual
npm run list-backups
npm run verify -- <backupId>        # or --all
npm run restore -- <backupId> [--target=dir] [--overwrite]
npm run policy
```

The CLI uses the same environment and state directories as the server and
disables the scheduler while it runs. `verify` exits non-zero on any mismatch.

## Security notes

- Bearer tokens are compared in constant time over SHA-256 digests; the token
  is never logged or persisted.
- Rate limits are per token (configurable) plus per-IP limits for failed
  authentication and pairing claims. `429` responses carry `Retry-After`.
- All authenticated responses and SSE frames use `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and
  `X-Frame-Options: DENY`.
- Unknown protocol majors are rejected with `426 PROTOCOL`. Error bodies never
  contain stack traces; logged errors are reduced to short messages.
- Pairing codes are single-use, expire after 10 minutes, and are stored only as
  hashes. The claim endpoint is public by design (the code is the credential)
  and rate-limited per IP.
- Storage paths are normalized; `..`, backslashes and NUL bytes are rejected.
  Local storage refuses symlinks and symlinked escapes.
- Run behind TLS, restrict the port to the panel/reverse proxy, and keep
  `BACKUP_DIR`/`RESTORE_DIR` on encrypted disk if the data is sensitive.
- No secrets belong in the repository. `.env*` files and runtime data
  directories are git-ignored.

## Tests

```bash
npm run typecheck
npm test
npm run build
```

The suite is fully offline:

- unit tests for timezone/day boundaries (including DST), token comparison,
  rate limiting, Range parsing, idempotency-key validation, path traversal,
  manifest sealing, policy validation and the checksum cache;
- integration tests that start the real HTTP server on an ephemeral port with
  a temporary local storage tree, and a second suite that runs against a local
  **HiDrive API mock** implementing `/dir`, `/meta` and `/file` with Range.
  These cover auth/401/403/429, health, overview, listing/pagination/search,
  HEAD/download/Range/416, backups, verification, corruption detection,
  integrity checks, retention, restore preview/idempotency/overwrite/conflicts,
  policy `If-Match`, pairing claim/cancel, device revocation, SSE replay and
  the no-live-HiDrive guarantee.

No test contacts `api.hidrive.strato.com` or any paid service.

## Known limitations

- **Single process only.** Scheduler, SSE replay buffer, rate limits and pairing
  sessions are in-memory. Do not run multiple replicas against one state
  directory; there is no leader election or distributed lock.
- **Backups are full copies on the adapter host.** There is no deduplication or
  incremental mode; size `BACKUP_DIR` for the whole data tree times the
  retention window.
- **Restores never write to HiDrive.** They materialize files under
  `RESTORE_DIR`; copying them back upstream is a separate operator action.
- **HiDrive quota is not available.** `/storage/summary.totalBytes` is `0`
  unless `STORAGE_TOTAL_BYTES` is set. `usedBytes` comes from a tree scan.
- **First checksum is expensive.** HiDrive exposes no SHA-256, so an object is
  streamed once per `(path, size, mtime)`; the cache caps at 100 000 entries.
- **Partial downloads are not re-hashed.** Range responses rely on the client
  verifying the full stream against the HEAD checksum, as the protocol
  specifies.
- **Directory operations are scan-based.** Search/sort read the whole directory
  (cap 20 000 entries); `/overview` and `/storage/summary` walk the tree with a
  60 s cache and `MAX_SCAN_FILES` cap.
- **SSE replay is a 500-event in-memory window.** Reconnect after a restart
  starts from now.
- **Live HiDrive has not been exercised by this repository's tests.** The
  driver follows the same API shape as the panel driver and is covered by a
  local mock; verify against the real account before relying on it.
- **No TLS termination.** Use a reverse proxy.
- Docker packaging is included and the image is dependency-free at runtime, but
  Docker was unavailable in the environment where this repository was
  assembled, so the image build itself was not executed there.
