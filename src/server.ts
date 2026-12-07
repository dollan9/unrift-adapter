import { createApplication } from "./app.js";
import { describeConfig, loadConfig } from "./config.js";
import { logger } from "./logger.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await createApplication(config);
  const port = await app.listen();
  logger.info("unrift-adapter listening", {
    port,
    address: config.bindAddress,
    ...describeConfig(config),
  });

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down", { signal });
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

main().catch((error) => {
  logger.error("failed to start", { reason: (error as Error).message });
  process.exit(1);
});
