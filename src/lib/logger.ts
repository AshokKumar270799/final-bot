import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const context = new AsyncLocalStorage<{ job: string; runId: string }>();
const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" });

// Never dump SDK request objects, headers, login responses or raw error messages.
export function errorFields(error: unknown) {
  const e = error as { name?: string; code?: string; error_type?: string; response?: { status?: number } } | null;
  const identifier = (value?: string) =>
    typeof value === "string" && /^[a-zA-Z][\w.-]{0,63}$/.test(value) ? value : undefined;
  return {
    errorType: identifier(e?.error_type) ?? identifier(e?.name) ?? "UnknownError",
    errorCode: identifier(e?.code),
    httpStatus: typeof e?.response?.status === "number" ? e.response.status : undefined,
  };
}

export function scheduled(job: string, task: () => Promise<void>) {
  return () => context.run({ job, runId: randomUUID() }, async () => {
    const start = Date.now();
    try {
      await task();
    } catch (error) {
      logger.error("Scheduler", "JOB_FAILED", { ...errorFields(error), durationMs: Date.now() - start });
    }
  });
}


const LOG_DIR = path.join(process.cwd(), "logs");

export type LogSeverity = "INFO" | "WARNING" | "ERROR";

export function logEvent(
  severity: LogSeverity,
  component: string,
  message: string,
  meta?: Record<string, unknown>,
): void {
  try {
    const now = new Date();
    const line = JSON.stringify({
      ...meta, ...context.getStore(), severity, component, message,
      timestamp: now.toISOString(), revision: process.env.K_REVISION,
    }, (key, value) => /password|secret|authorization|cookie|token|api_?key|totp/i.test(key)
      ? "[REDACTED]" : value);
    if (severity === "ERROR") console.error(line);
    else if (severity === "WARNING") console.warn(line);
    else console.log(line);

    // Cloud deployments use stdout. Avoid exposing trading logs through the local reader.
    if (process.env.NODE_ENV === "production" || process.env.K_SERVICE) return;
    const file = path.join(LOG_DIR, `bot-${day.format(now)}.log`);
    void mkdir(LOG_DIR, { recursive: true })
      .then(() => appendFile(file, `${line}\n`, "utf8"))
      .catch(() => {});
  } catch {
    // A logging failure must never interrupt order handling.
  }
}

export const logger = {
  info: (component: string, message: string, meta?: Record<string, unknown>) =>
    logEvent("INFO", component, message, meta),
  warn: (component: string, message: string, meta?: Record<string, unknown>) =>
    logEvent("WARNING", component, message, meta),
  error: (component: string, message: string, meta?: Record<string, unknown>) =>
    logEvent("ERROR", component, message, meta),
};

// Group rejected symbols by reason to keep each scan searchable without hundreds of lines.
export function decisionLog(component: string) {
  const reasons = new Map<string, string[]>();
  return {
    skip(symbol: string, reason: string) {
      const symbols = reasons.get(reason) ?? [];
      symbols.push(symbol);
      reasons.set(reason, symbols);
    },
    report() {
      for (const [reason, symbols] of reasons) {
        logger.info(component, "CANDIDATES_SKIPPED", { reason, symbols, count: symbols.length });
      }
    },
  };
}

export async function logSubmission<T extends { order_id: string }>(
  component: string,
  details: Record<string, unknown>,
  submit: () => Promise<T>,
): Promise<T> {
  logger.info(component, "ORDER_SUBMITTING", details);
  try {
    const order = await submit();
    logger.info(component, "ORDER_ACKNOWLEDGED", {
      ...details, orderId: order.order_id, fillVerified: false,
    });
    return order;
  } catch (error) {
    logger.error(component, "ORDER_SUBMISSION_FAILED", { ...details, ...errorFields(error) });
    throw error;
  }
}
