import { createApplication, type Application } from "./app.js";
import { loadConfig } from "./config.js";
import { isBackupType, type BackupType } from "./backups/manifest.js";
import { logger } from "./logger.js";

const COMMANDS = ["backup", "verify", "restore", "list-backups", "policy", "server", "help"];

function usage(): string {
  return `Unrift adapter CLI

  backup [manual|scheduled|pre-restore]   create a backup archive
  list-backups                            list archives newest first
  verify <backupId> | --all               re-hash an archive against its manifest
  restore <backupId> [--target=dir] [--overwrite]
                                          restore to an isolated directory
  policy                                  print the backup policy
  server                                  start the HTTP server (same as npm start)

Configuration is read from the environment; see .env.example.
`;
}

async function waitForJob(app: Application, jobId: string): Promise<void> {
  const deadline = Date.now() + 30 * 60 * 1000;
  while (Date.now() < deadline) {
    const job = app.services.jobs.get(jobId);
    if (!job) throw new Error(`Job ${jobId} disappeared`);
    if (job.status === "completed" || job.status === "failed") {
      process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
      if (job.status === "failed") process.exitCode = 1;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Timed out waiting for the restore job");
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "help";
  if (!COMMANDS.includes(command)) {
    process.stderr.write(`Unknown command: ${command}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  if (command === "help") {
    process.stdout.write(usage());
    return;
  }

  const config = loadConfig();
  const app = await createApplication(config, { startScheduler: false });

  try {
    switch (command) {
      case "backup": {
        const type = (process.argv[3] ?? "manual") as BackupType;
        if (!isBackupType(type)) throw new Error("Backup type must be manual, scheduled or pre-restore");
        const item = await app.services.backups.create(type, (processed, total) => {
          if (processed % 50 === 0 || processed === total) {
            process.stderr.write(`copied ${processed}/${total}\n`);
          }
        });
        process.stdout.write(`${JSON.stringify(item, null, 2)}\n`);
        break;
      }
      case "list-backups": {
        const items = await app.services.backups.list();
        process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
        break;
      }
      case "verify": {
        const arg = process.argv[3];
        if (!arg) throw new Error("verify requires a backup id or --all");
        const ids =
          arg === "--all"
            ? (await app.services.backups.list()).map((item) => item.id)
            : [arg];
        let failed = false;
        for (const id of ids) {
          const report = await app.services.backups.verify(id);
          process.stdout.write(`${JSON.stringify({ backupId: id, ...report }, null, 2)}\n`);
          if (!report.ok) failed = true;
        }
        if (failed) process.exitCode = 1;
        break;
      }
      case "restore": {
        const backupId = process.argv[3];
        if (!backupId) throw new Error("restore requires a backup id");
        const targetArg = process.argv.find((arg) => arg.startsWith("--target="));
        const overwrite = process.argv.includes("--overwrite");
        const preview = await app.services.restore.preview(backupId);
        process.stderr.write(
          `restore preview: ${preview.fileCount} files, ${preview.bytes} bytes, ${preview.conflicts.length} conflicts\n`,
        );
        const { jobId } = await app.services.restore.start(backupId, {
          target: targetArg?.slice("--target=".length),
          overwrite,
        });
        await waitForJob(app, jobId);
        break;
      }
      case "policy": {
        process.stdout.write(`${JSON.stringify(app.services.policy.get(), null, 2)}\n`);
        break;
      }
      case "server": {
        const port = await app.listen();
        logger.info("unrift-adapter listening", { port });
        await new Promise<void>((resolve) => {
          const stop = () => resolve();
          process.on("SIGINT", stop);
          process.on("SIGTERM", stop);
        });
        break;
      }
    }
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  logger.error("cli failed", { reason: (error as Error).message });
  process.exit(1);
});
