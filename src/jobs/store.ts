import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { atomicWriteJson } from "../fs-utils.js";

export type JobKind = "integrity" | "restore" | "backup";
export type JobStatus = "queued" | "running" | "completed" | "failed";

export interface Job<T = unknown> {
  id: string;
  kind: JobKind;
  status: JobStatus;
  progress: number;
  startedAt: string;
  updatedAt: string;
  error: string | null;
  result: T | null;
}

interface JobFile {
  version: 1;
  jobs: Record<string, Job>;
}

const TERMINAL: JobStatus[] = ["completed", "failed"];
const MAX_JOBS = 200;

/**
 * Durable job registry. Progress is coalesced before writing; terminal
 * transitions are flushed immediately. Jobs that were running when the process
 * stopped are marked failed on startup.
 */
export class JobStore {
  private jobs: Record<string, Job> = {};
  private loaded = false;
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async init(): Promise<void> {
    try {
      const raw = await readFile(this.path, "utf8");
      const parsed = JSON.parse(raw) as JobFile;
      if (parsed?.version === 1 && parsed.jobs) this.jobs = parsed.jobs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`Cannot read job state: ${(error as Error).message}`);
      }
    }
    this.loaded = true;
    let changed = false;
    for (const job of Object.values(this.jobs)) {
      if (!TERMINAL.includes(job.status)) {
        job.status = "failed";
        job.error = "Interrupted by server restart";
        job.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) await this.persist();
  }

  create<T>(kind: JobKind): Job<T> {
    this.ensureLoaded();
    const now = new Date().toISOString();
    const job: Job<T> = {
      id: `job_${kind}_${randomBytes(6).toString("hex")}`,
      kind,
      status: "queued",
      progress: 0,
      startedAt: now,
      updatedAt: now,
      error: null,
      result: null,
    };
    this.jobs[job.id] = job as Job;
    this.trim();
    this.markDirty();
    return job;
  }

  get<T>(id: string): Job<T> | null {
    this.ensureLoaded();
    return (this.jobs[id] as Job<T> | undefined) ?? null;
  }

  update<T>(id: string, patch: Partial<Job<T>>): Job<T> {
    this.ensureLoaded();
    const current = this.jobs[id];
    if (!current) throw new Error(`Unknown job ${id}`);
    const next = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    } as Job<T>;
    this.jobs[id] = next as Job;
    if (TERMINAL.includes(next.status)) {
      void this.flush();
    } else {
      this.markDirty();
    }
    return next;
  }

  list(): Job[] {
    this.ensureLoaded();
    return Object.values(this.jobs);
  }

  /** Drop a job that never started, e.g. when target validation fails. */
  remove(id: string): void {
    this.ensureLoaded();
    if (!this.jobs[id]) return;
    delete this.jobs[id];
    this.markDirty();
  }

  private ensureLoaded(): void {
    if (!this.loaded) throw new Error("Job store used before init()");
  }

  private markDirty(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, 400);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    await this.persist();
  }

  private persist(): Promise<void> {
    const snapshot: JobFile = { version: 1, jobs: this.jobs };
    this.queue = this.queue.then(() => atomicWriteJson(this.path, snapshot));
    return this.queue;
  }

  private trim(): void {
    const all = Object.entries(this.jobs);
    if (all.length <= MAX_JOBS) return;
    const sorted = all.sort(
      (a, b) => Date.parse(a[1].startedAt) - Date.parse(b[1].startedAt),
    );
    for (const [id] of sorted.slice(0, all.length - MAX_JOBS)) {
      delete this.jobs[id];
    }
  }

  async close(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flush();
  }
}
