import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api, startTestApp, type TestContext } from "../helpers/app.js";
import { createTempRoot, removeTempRoot } from "../helpers/temp.js";

interface SseEvent {
  id?: string;
  data?: any;
}

function parseFrame(raw: string): SseEvent | null {
  let id: string | undefined;
  let data: string | undefined;
  for (const line of raw.split("\n")) {
    if (line.startsWith("id:")) id = line.slice(3).trim();
    if (line.startsWith("data:")) data = line.slice(5).trim();
  }
  if (!data) return null;
  return { id, data: JSON.parse(data) };
}

async function readSse(
  ctx: TestContext,
  headers: Record<string, string>,
  predicate: (events: SseEvent[]) => boolean,
  timeoutMs = 5000,
): Promise<SseEvent[]> {
  const controller = new AbortController();
  const response = await fetch(`${ctx.base}/api/v1/events`, {
    headers: { Authorization: `Bearer ${ctx.token}`, Accept: "text/event-stream", ...headers },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      let timer: NodeJS.Timeout | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("SSE read timed out")), remaining);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const event = parseFrame(frame);
        if (event) events.push(event);
        if (predicate(events)) return events;
        index = buffer.indexOf("\n\n");
      }
    }
    throw new Error("Timed out waiting for SSE events");
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

let root: string;
let ctx: TestContext;

beforeEach(async () => {
  root = await createTempRoot();
  ctx = await startTestApp(root);
});

afterEach(async () => {
  await ctx.close();
  await removeTempRoot(root);
});

describe("server-sent events", () => {
  it("requires authentication", async () => {
    const result = await api(ctx, "/api/v1/events", { token: null });
    expect(result.status).toBe(401);
  });

  it("streams published events as SSE frames", async () => {
    const eventsPromise = readSse(ctx, {}, (events) =>
      events.some((event) => event.data?.type === "backup.completed"),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    ctx.app.services.events.publish("backup.completed", { backupId: "bkp_test" });

    const events = await eventsPromise;
    const completed = events.find((event) => event.data?.type === "backup.completed");
    expect(completed).toBeDefined();
    expect(completed!.id).toMatch(/^evt_\d+$/);
    expect(completed!.data.payload).toEqual({ backupId: "bkp_test" });
    expect(completed!.data.at).toBeTypeOf("string");
  });

  it("replays events after Last-Event-ID on reconnect", async () => {
    const firstPromise = readSse(ctx, {}, (events) =>
      events.some((event) => event.data?.type === "backup.completed"),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    ctx.app.services.events.publish("backup.completed", { backupId: "bkp_one" });
    const first = await firstPromise;
    const firstEvent = first.find((event) => event.data?.type === "backup.completed")!;

    ctx.app.services.events.publish("restore.completed", { backupId: "bkp_one" });

    const replayed = await readSse(
      ctx,
      { "Last-Event-ID": firstEvent.id! },
      (events) => events.some((event) => event.data?.type === "restore.completed"),
    );
    const restored = replayed.find((event) => event.data?.type === "restore.completed");
    expect(restored).toBeDefined();
    expect(restored!.data.payload).toEqual({ backupId: "bkp_one" });
  });
});
