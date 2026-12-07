export type UnriftEventType =
  | "heartbeat"
  | "connection"
  | "backup.completed"
  | "integrity.completed"
  | "restore.completed"
  | "device.paired";

export interface UnriftEvent {
  id: string;
  type: UnriftEventType;
  at: string;
  payload: Record<string, unknown>;
}

export type EventListener = (event: UnriftEvent) => void;

/**
 * In-process event fan-out with a replay buffer for Last-Event-ID. Heartbeats
 * are generated per SSE connection and are not buffered.
 */
export class EventBus {
  private seq = 0;
  private readonly buffer: UnriftEvent[] = [];
  private readonly listeners = new Set<EventListener>();

  constructor(private readonly maxBuffer = 500) {}

  publish(type: UnriftEventType, payload: Record<string, unknown>): UnriftEvent {
    this.seq += 1;
    const event: UnriftEvent = {
      id: `evt_${this.seq}`,
      type,
      at: new Date().toISOString(),
      payload,
    };
    this.buffer.push(event);
    if (this.buffer.length > this.maxBuffer) this.buffer.shift();
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber is dropped by its own SSE writer.
      }
    }
    return event;
  }

  /**
   * Per-connection heartbeat: advances the id sequence so reconnects see a
   * monotonic cursor, but is not buffered or broadcast to other clients.
   */
  heartbeat(): UnriftEvent {
    this.seq += 1;
    return {
      id: `evt_${this.seq}`,
      type: "heartbeat",
      at: new Date().toISOString(),
      payload: {},
    };
  }

  replayAfter(lastEventId: string | null): UnriftEvent[] {
    if (!lastEventId) return [];
    const match = /^evt_(\d+)$/.exec(lastEventId);
    if (!match) return [];
    const last = Number(match[1]);
    return this.buffer.filter((event) => Number(event.id.slice(4)) > last);
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}

export function sseFrame(event: UnriftEvent): string {
  return `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
}
