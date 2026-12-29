/**
 * Sentry behind an adapter (R6): zero-dependency envelope POST to the Sentry
 * store API. No-op when SENTRY_DSN is unset; every string in the event passes
 * through the secret redactor before it leaves the process. Send failures are
 * swallowed — error reporting must never break a request.
 */
import { randomUUID } from "node:crypto";
import { scanAndRedactSecrets } from "../util.js";

export interface SentryEventContext {
  requestId?: string;
  tags?: Record<string, string>;
}

export interface SentryClient {
  enabled: boolean;
  capture(err: unknown, context?: SentryEventContext): void;
}

interface ParsedDsn {
  origin: string; // protocol//host[:port]
  key: string;
  projectId: string;
}

function parseDsn(dsn: string): ParsedDsn | null {
  try {
    const url = new URL(dsn);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const key = decodeURIComponent(url.username);
    const projectId = url.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!key || !projectId) return null;
    const port = url.port ? `:${url.port}` : "";
    return { origin: `${url.protocol}//${url.hostname}${port}`, key, projectId };
  } catch {
    return null;
  }
}

/** Recursively redact every string in a JSON-serialisable value. */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return scanAndRedactSecrets(value).text;
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

export function createSentryClient(dsn: string, fetchImpl: typeof fetch = fetch): SentryClient {
  const parsed = parseDsn(dsn);
  if (!parsed) return { enabled: false, capture() {} };

  const envelopeUrl = `${parsed.origin}/api/${parsed.projectId}/envelope/`;
  const authHeader = `Sentry sentry_version=7, sentry_key=${parsed.key}`;

  return {
    enabled: true,
    capture(err: unknown, context: SentryEventContext = {}): void {
      const error = err instanceof Error ? err : new Error(String(err));
      const event = {
        event_id: randomUUID().replaceAll("-", ""),
        timestamp: Math.floor(Date.now() / 1000),
        platform: "node",
        level: "error",
        exceptions: [{ type: error.name, value: error.message }],
        tags: { ...(context.tags ?? {}), ...(context.requestId ? { request_id: context.requestId } : {}) },
      };
      const redacted = JSON.stringify(redactDeep(event));
      const header = JSON.stringify({ event_id: event.event_id, sent_from: `specforge@${parsed.origin.replace(/^https?:\/\//, "")}` });
      const item = JSON.stringify({ type: "event", content_type: "application/json" });
      const body = `${header}\n${item}\n${redacted}\n`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      void fetchImpl(envelopeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-ndjson", "X-Sentry-Auth": authHeader },
        body,
        signal: controller.signal,
      }).catch(() => undefined).finally(() => clearTimeout(timer));
    },
  };
}

let cached: SentryClient | null = null;

/** Lazily built from SENTRY_DSN; no-op (disabled) when unset or malformed. */
export function getSentry(): SentryClient {
  if (!cached) {
    cached = createSentryClient((process.env.SENTRY_DSN ?? "").trim());
  }
  return cached;
}
