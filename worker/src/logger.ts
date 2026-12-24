export type LogMeta = Record<string, unknown>;

export type Logger = {
  info(message: string, meta?: LogMeta): void;
  warn(message: string, meta?: LogMeta): void;
  error(message: string, meta?: LogMeta): void;
};

type LogSink = Pick<Console, "log" | "error">;

export function createLogger(
  prefix = "worker",
  sink: LogSink = console,
): Logger {
  const emit = (
    level: "info" | "warn" | "error",
    message: string,
    meta: LogMeta = {},
  ) => {
    const line = JSON.stringify({ level, message, ...meta });
    if (level === "info") {
      sink.log(`[${prefix}] ${line}`);
    } else {
      sink.error(`[${prefix}] ${line}`);
    }
  };
  return {
    info: (message, meta) => emit("info", message, meta),
    warn: (message, meta) => emit("warn", message, meta),
    error: (message, meta) => emit("error", message, meta),
  };
}
