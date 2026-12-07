type Level = "debug" | "info" | "warn" | "error";

const SENSITIVE_KEYS = new Set([
  "authorization",
  "token",
  "code",
  "refresh_token",
  "access_token",
  "client_secret",
  "pairingcode",
]);

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

function clean(fields?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
    if (value instanceof Error) {
      out[key] = { name: value.name, message: value.message };
    } else {
      out[key] = value;
    }
  }
  return out;
}

function write(level: Level, message: string, fields?: Record<string, unknown>): void {
  const record = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...clean(fields),
  };
  const line = `${JSON.stringify(record)}\n`;
  if (level === "error") process.stderr.write(line);
  else process.stdout.write(line);
}

export const logger: Logger = {
  debug: (m, f) => {
    if (process.env.LOG_LEVEL === "debug") write("debug", m, f);
  },
  info: (m, f) => write("info", m, f),
  warn: (m, f) => write("warn", m, f),
  error: (m, f) => write("error", m, f),
};
