import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "./app.js";

export async function seedStorage(
  ctx: TestContext,
  files: Record<string, string | Buffer>,
): Promise<void> {
  const root = ctx.config.localDir;
  if (!root) throw new Error("seedStorage requires local storage");
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, ...path.split("/").filter(Boolean));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
}
