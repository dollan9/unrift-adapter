import type { Config } from "./config.js";
import type { BackupManager } from "./backups/backup-manager.js";
import type { BackupPolicy } from "./backups/policy.js";
import { dayRange, dateInZone, isWithin } from "./time.js";
import type { ScanService } from "./scan.js";
import type { StorageService } from "./storage-service.js";
import type { Scheduler } from "./scheduler.js";

export interface DayOverview {
  date: string;
  timezone: string;
  generatedAt: string;
  metrics: {
    projects: number;
    activeAgents: number;
    completed: number;
    dataAddedBytes: number;
    filesAdded: number;
  };
  projects: unknown[];
  agents: unknown[];
  activity: { verified: unknown[]; unverified: unknown[] };
  knowledge: unknown[];
  storage: { usedBytes: number; totalBytes: number } | null;
  health: {
    connection: "connected" | "degraded" | "disconnected";
    backup: {
      status: "healthy" | "warning" | "critical" | "unknown";
      lastRunAt: string | null;
      nextRunAt: string | null;
      sizeBytes: number | null;
      integrity: "verified" | "unverified" | "unknown";
    };
  };
}

/**
 * Overview is derived only from data the adapter can actually observe:
 * the storage tree, completed backups and the backup schedule. Project,
 * agent, activity and knowledge feeds have no source here, so they are empty
 * rather than synthetic.
 */
export class OverviewService {
  constructor(
    private readonly config: Config,
    private readonly storage: StorageService,
    private readonly scan: ScanService,
    private readonly backups: BackupManager,
    private readonly scheduler: Scheduler,
    private readonly policy: () => BackupPolicy,
  ) {}

  async get(date: string): Promise<DayOverview> {
    const range = dayRange(date, this.config.timezone);
    const scan = await this.scan.get();
    const summary = await this.storage.summary();
    const backupItems = await this.backups.list();
    const todays = backupItems.filter((item) => isWithin(item.createdAt, range));
    const latest = backupItems[0] ?? null;

    let filesAdded = 0;
    let dataAddedBytes = 0;
    for (const file of scan.files) {
      if (isWithin(file.modifiedAt, range)) {
        filesAdded += 1;
        dataAddedBytes += file.size;
      }
    }

    let backupStatus: "healthy" | "warning" | "critical" | "unknown" = "unknown";
    let integrity: "verified" | "unverified" | "unknown" = "unknown";
    if (latest) {
      integrity = latest.integrity;
      backupStatus = latest.integrity === "verified" ? "healthy" : "warning";
      const policy = this.policy();
      const maxAge = policy.retentionDays * 24 * 60 * 60 * 1000;
      if (Date.now() - Date.parse(latest.createdAt) > maxAge) {
        backupStatus = "critical";
      }
    }

    return {
      date,
      timezone: this.config.timezone,
      generatedAt: new Date().toISOString(),
      metrics: {
        projects: 0,
        activeAgents: 0,
        completed: todays.length,
        dataAddedBytes,
        filesAdded,
      },
      projects: [],
      agents: [],
      activity: { verified: [], unverified: [] },
      knowledge: [],
      storage:
        summary.totalBytes > 0
          ? { usedBytes: summary.usedBytes, totalBytes: summary.totalBytes }
          : null,
      health: {
        connection: "connected",
        backup: {
          status: backupStatus,
          lastRunAt: latest?.createdAt ?? null,
          nextRunAt: this.scheduler.nextRunAt(),
          sizeBytes: latest?.bytes ?? null,
          integrity,
        },
      },
    };
  }

  today(): string {
    return dateInZone(new Date(), this.config.timezone);
  }
}
