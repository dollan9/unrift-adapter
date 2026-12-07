import { readFile } from "node:fs/promises";
import type { BackupManager } from "./backups/backup-manager.js";
import { intervalMs, type BackupPolicy } from "./backups/policy.js";
import type { EventBus } from "./events/bus.js";
import { atomicWriteJson } from "./fs-utils.js";
import { logger } from "./logger.js";

interface SchedulerState {
  version: 1;
  lastAttemptAt: string | null;
  lastCompletedAt: string | null;
}

/**
 * Interval scheduler driven by the backup policy. It is deliberately simple:
 * one tick per 30 s, at most one backup at a time, and a failed attempt waits a
 * full interval before retrying (no tight retry loop).
 */
export class Scheduler {
  private state: SchedulerState = {
    version: 1,
    lastAttemptAt: null,
    lastCompletedAt: null,
  };
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly path: string;

  constructor(
    stateDir: string,
    private readonly enabled: boolean,
    private readonly backups: BackupManager,
    private readonly policy: () => BackupPolicy,
    private readonly events: EventBus,
  ) {
    this.path = `${stateDir}/scheduler.json`;
  }

  async init(): Promise<void> {
    try {
      const raw = await readFile(this.path, "utf8");
      const parsed = JSON.parse(raw) as SchedulerState;
      if (parsed?.version === 1) this.state = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Cannot read scheduler state: ${(error as Error).message}`);
      }
    }
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => void this.tick(), 30_000);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  nextRunAt(): string | null {
    if (!this.enabled) return null;
    const base = this.state.lastAttemptAt
      ? Date.parse(this.state.lastAttemptAt)
      : Date.now();
    return new Date(base + intervalMs(this.policy().frequency)).toISOString();
  }

  private async tick(): Promise<void> {
    if (this.running || !this.enabled) return;
    if (this.backups.isRunning) return;
    const base = this.state.lastAttemptAt
      ? Date.parse(this.state.lastAttemptAt)
      : 0;
    const due = Date.now() >= base + intervalMs(this.policy().frequency);
    if (!due) return;

    this.running = true;
    this.state.lastAttemptAt = new Date().toISOString();
    await this.persist();
    try {
      const item = await this.backups.create("scheduled");
      this.state.lastCompletedAt = item.createdAt;
      await this.persist();
      this.events.publish("backup.completed", { backupId: item.id });
    } catch (error) {
      logger.error("Scheduled backup failed", {
        reason: (error as Error).message,
      });
    } finally {
      this.running = false;
    }
  }

  private persist(): Promise<void> {
    return atomicWriteJson(this.path, this.state);
  }
}
