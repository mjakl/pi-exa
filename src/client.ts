import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";

const API = "https://api.exa.ai";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const KEY_FILE = "pi-exa.env";

export class ExaError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly requestId?: string;

  constructor(code: string, message: string, status?: number, requestId?: string) {
    super(message);
    this.code = code;
    this.status = status;
    this.requestId = requestId;
  }
}

export function invalid(message: string): never {
  throw new ExaError("invalid_input", message);
}

export type RecordValue = Record<string, unknown>;

export function record(value: unknown): RecordValue | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  return value as RecordValue;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

async function apiKey(agentDir: string, signal: AbortSignal) {
  const explicit = process.env.EXA_API_KEY?.trim();
  if (explicit) return explicit;
  try {
    const env = parseEnv(await readFile(join(agentDir, "extensions", KEY_FILE), { encoding: "utf8", signal }));
    const key = env.EXA_API_KEY?.trim();
    if (key) return key;
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ExaError("key_file", `Cannot read the Exa key file. Check extensions/${KEY_FILE} in the Pi agent directory.`);
    }
  }
  throw new ExaError("missing_key", `Set EXA_API_KEY or put EXA_API_KEY in extensions/${KEY_FILE} in the Pi agent directory (mode 0600).`);
}

function redactWith(key: string) {
  const forms = [...new Set([key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)])];
  return (value: string) => {
    for (const form of forms) value = value.replaceAll(form, "[redacted]");
    return value;
  };
}

// One FIFO for the extension, including reads of response bodies. Backoff does not occupy a slot.
let active = 0;
const waiting: (() => void)[] = [];

async function acquire(signal: AbortSignal) {
  signal.throwIfAborted();
  if (active < 3) {
    active++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const grant = () => {
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      waiting.splice(waiting.indexOf(grant), 1);
      reject(signal.reason);
    };
    waiting.push(grant);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function release() {
  const next = waiting.shift();
  if (next) next();
  else active--;
}

function retryDelay(value: string | null) {
  if (!value) return 500;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? 500 : Math.max(0, date - Date.now());
}

const TOO_LARGE = Symbol("response too large");

async function readJson(response: Response, signal: AbortSignal): Promise<RecordValue | typeof TOO_LARGE | undefined> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) return TOO_LARGE;
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    try {
      return record(JSON.parse(chunks.join("")));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  } finally {
    // Do not wait for a broken peer to finish an abandoned body.
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function httpError(status: number, tag: unknown, requestId?: string) {
  switch (status) {
    case 400: return new ExaError("rejected_input", "Exa rejected the request. Check the tool inputs and supported filter combinations.", status, requestId);
    case 401: return new ExaError("auth", `Exa rejected the API key. Check EXA_API_KEY and extensions/${KEY_FILE}.`, status, requestId);
    case 402: return new ExaError("billing", tag === "NO_MORE_CREDITS" ? "Exa is out of credits. Check the Exa dashboard." : "Exa requires payment. Check credits and spending limits in the Exa dashboard.", status, requestId);
    case 403: return new ExaError("forbidden", "Exa denied access. Check plan permissions or Exa policy.", status, requestId);
    case 429: return new ExaError("rate_limit", "Exa rate or concurrency limit reached. Wait before trying again.", status, requestId);
    case 503: return new ExaError("unavailable", "Exa is temporarily unavailable.", status, requestId);
    case 504: return new ExaError("timeout", "Exa's server timed out; the request was not replayed.", status, requestId);
    default: return new ExaError("http", `Exa request failed (HTTP ${status}).`, status, requestId);
  }
}

export function describeError(error: ExaError) {
  return `${error.message}${error.requestId ? ` Request ID: ${error.requestId}.` : ""}`;
}

export async function withExa<T>(agentDir: string, timeoutMs: number, caller: AbortSignal | undefined, run: (client: ExaClient, signal: AbortSignal) => Promise<T>) {
  const deadline = new AbortController();
  const end = performance.now() + timeoutMs;
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;

  function failure(error: unknown, requestId?: string): ExaError {
    if (caller?.aborted) return new ExaError("cancelled", "Exa tool cancelled locally.", undefined, requestId);
    if (deadline.signal.aborted) return new ExaError("timeout", "Exa tool deadline exceeded; pending work was cancelled locally, not replayed.", undefined, requestId);
    if (error instanceof ExaError) return error;
    return new ExaError("internal", "Exa tool failed locally.", undefined, requestId);
  }

  try {
    signal.throwIfAborted();
    const key = await apiKey(agentDir, signal);
    if (!/^[\x21-\x7e]+$/.test(key)) throw new ExaError("auth", "EXA_API_KEY is not a valid single-line API key.");
    const redact = redactWith(key);
    const safeId = (value: unknown) => typeof value === "string" && /^[a-z\d_.:-]{1,120}$/i.test(value) && redact(value) === value ? value : undefined;

    return await run({ redact, async post(path, body) {
      let requestId: string | undefined;
      try {
        for (let attempt = 0; ; attempt++) {
          await acquire(signal);
          let status: number;
          let json: RecordValue | typeof TOO_LARGE | undefined;
          let retryAfter: string | null;
          try {
            signal.throwIfAborted();
            // A retry can itself fail before returning headers; retain the last known ID.
            const response = await fetch(API + path, {
              method: "POST",
              headers: { "content-type": "application/json", "x-api-key": key },
              body: JSON.stringify(body),
              redirect: "manual",
              signal,
            });
            status = response.status;
            requestId = safeId(response.headers.get("x-request-id")) ?? requestId;
            if (status >= 300 && status < 400) {
              void response.body?.cancel().catch(() => {});
              throw new ExaError("redirect", "Exa returned a redirect; it was not followed.", status, requestId);
            }
            retryAfter = response.headers.get("retry-after");
            json = await readJson(response, signal);
            signal.throwIfAborted();
          } catch (error) {
            if (error instanceof ExaError || signal.aborted) throw error;
            throw new ExaError("network", "Exa connection or response read failed; the request was not replayed.", undefined, requestId);
          } finally {
            release();
          }
          if (json === TOO_LARGE) {
            if (status >= 200 && status < 300) {
              throw new ExaError("response_too_large", "Exa response exceeded the local 2 MiB safety limit; no evidence from this response was retained.", undefined, requestId);
            }
            json = undefined;
          }
          requestId = safeId(json?.requestId) ?? requestId;
          if (status >= 200 && status < 300) {
            if (!json) throw malformed(requestId);
            return { data: json, requestId };
          }
          const wait = retryDelay(retryAfter);
          if (attempt === 0 && (status === 429 || (status === 503 && json?.tag === "SERVICE_OVERLOADED")) && wait < end - performance.now()) {
            await sleep(wait, undefined, { signal });
            continue;
          }
          throw httpError(status, json?.tag, requestId);
        }
      } catch (error) {
        throw failure(error, requestId);
      }
    } }, signal);
  } catch (error) {
    // Keep an already sanitized error, including any request ID from the HTTP boundary.
    throw error instanceof ExaError ? error : failure(error);
  } finally {
    clearTimeout(timer);
  }
}

export interface ExaClient {
  redact: (text: string) => string;
  post: (path: "/search" | "/contents", body: RecordValue) => Promise<ExaResponse>;
}

export interface ExaResponse {
  data: RecordValue;
  requestId?: string;
}

export function malformed(requestId?: string) {
  return new ExaError("malformed_response", "Exa returned an unreadable or invalid response.", undefined, requestId);
}
