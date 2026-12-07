import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function createTempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "unrift-adapter-test-"));
}

export async function removeTempRoot(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}
