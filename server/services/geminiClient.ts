/**
 * Resilient Gemini API client with exponential backoff, jitter,
 * RetryInfo-aware delays, and automatic model fallback.
 *
 * Addresses HTTP 503 / UNAVAILABLE / MODEL_CAPACITY_EXHAUSTED (error 2010)
 * from cloudcode-pa.googleapis.com for gemini-3.8-flash-high.
 *
 * Usage:
 *   import { gemini } from './geminiClient.ts';
 *   const text = await gemini.generateText('Summarise this…');
 */

import { GoogleGenAI, type GenerateContentResponse } from '@google/genai';

// ─── Configuration ───────────────────────────────────────────────────────────

/** Ordered list of models to try. First is preferred; rest are fallbacks. */
const MODEL_CASCADE: readonly string[] = [
  'gemini-3.8-flash-high',
  'gemini-3.8-flash',       // same family, standard tier
  'gemini-2.5-flash',       // previous-gen fallback
  'gemini-2.0-flash',       // lightweight fallback
] as const;

/** Maximum retry attempts *per model* before falling through to the next. */
const MAX_RETRIES_PER_MODEL = 3;

/** Base delay (ms) for exponential backoff when no RetryInfo is provided. */
const BASE_DELAY_MS = 2_000;

/** Maximum backoff cap (ms). */
const MAX_DELAY_MS = 120_000;

/** Jitter factor: actual delay = computed * (1 ± JITTER_FACTOR/2). */
const JITTER_FACTOR = 0.3;

// ─── Types ───────────────────────────────────────────────────────────────────

interface RetryContext {
  trajectoryId?: string;
  traceId?: string;
  operationLabel?: string;
}

interface GeminiErrorDetail {
  '@type'?: string;
  retryDelay?: string;          // e.g. "59s"
}

interface GeminiApiError extends Error {
  status?: number;
  code?: number | string;
  details?: GeminiErrorDetail[];
  errorDetails?: GeminiErrorDetail[];
  httpHeaders?: Record<string, string>;
}

type LogLevel = 'info' | 'warn' | 'error';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function log(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    component: 'GeminiClient',
    message,
    ...meta,
  };
  if (level === 'error') {
    console.error(JSON.stringify(entry));
  } else if (level === 'warn') {
    console.warn(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }
}

/**
 * Parse a google.rpc.RetryInfo retryDelay string (e.g. "59s", "1.5s", "120s")
 * into milliseconds.  Returns `undefined` when the value cannot be parsed.
 */
function parseRetryDelay(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = raw.match(/^(\d+(?:\.\d+)?)s$/);
  if (!match) return undefined;
  const seconds = parseFloat(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(seconds * 1000, MAX_DELAY_MS);
}

/**
 * Extract a RetryInfo delay (ms) from an error thrown by @google/genai.
 * The SDK may surface it in `.details`, `.errorDetails`, or inside the
 * message string itself.
 */
function extractRetryDelayMs(err: GeminiApiError): number | undefined {
  // Check structured details arrays
  const detailArrays = [err.details, err.errorDetails].filter(Boolean) as GeminiErrorDetail[][];
  for (const details of detailArrays) {
    for (const d of details) {
      if (d['@type']?.includes('RetryInfo') && d.retryDelay) {
        return parseRetryDelay(d.retryDelay);
      }
    }
  }
  // Fallback: try to extract from error message (some SDK versions embed it)
  const msgMatch = err.message?.match(/retryDelay["\s:]+(\d+(?:\.\d+)?)s/i);
  if (msgMatch) return parseRetryDelay(`${msgMatch[1]}s`);
  return undefined;
}

/** True when the error indicates a capacity / availability problem worth retrying. */
function isRetryableError(err: GeminiApiError): boolean {
  const status = err.status ?? (typeof err.code === 'number' ? err.code : undefined);

  // HTTP 503 Service Unavailable
  if (status === 503) return true;

  // HTTP 429 Too Many Requests / Resource Exhausted
  if (status === 429) return true;

  // gRPC UNAVAILABLE (14) — sometimes surfaced as `code`
  if (err.code === 14 || err.code === 'UNAVAILABLE') return true;

  // Keyword match for capacity-exhaustion messages
  const msg = (err.message ?? '').toLowerCase();
  if (
    msg.includes('unavailable') ||
    msg.includes('capacity_exhausted') ||
    msg.includes('model_capacity_exhausted') ||
    msg.includes('resource_exhausted') ||
    msg.includes('overloaded') ||
    msg.includes('503')
  ) {
    return true;
  }

  return false;
}

/** Add symmetric jitter to a delay value. */
function addJitter(delayMs: number): number {
  const jitter = delayMs * JITTER_FACTOR * (Math.random() - 0.5);
  return Math.max(0, Math.round(delayMs + jitter));
}

/** Compute backoff delay for attempt `n` (0-indexed). */
function backoffDelay(attempt: number): number {
  const raw = BASE_DELAY_MS * Math.pow(2, attempt);
  return addJitter(Math.min(raw, MAX_DELAY_MS));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Client class ────────────────────────────────────────────────────────────

class ResilientGeminiClient {
  private readonly sdk: GoogleGenAI;

  constructor() {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        'GEMINI_API_KEY is not set.  Add it to your environment or .env file.',
      );
    }
    this.sdk = new GoogleGenAI({ apiKey });
  }

  // ── Core: generate with retry + fallback ──────────────────────────────────

  /**
   * Generate text content using the model cascade.
   *
   * Tries each model in `MODEL_CASCADE` up to `MAX_RETRIES_PER_MODEL` times,
   * honouring any `google.rpc.RetryInfo.retryDelay` returned by the server
   * and falling back to exponential backoff with jitter otherwise.
   *
   * @param prompt     The user prompt to send.
   * @param options    Optional system instruction and retry context metadata.
   * @returns          The generated text.
   */
  async generateText(
    prompt: string,
    options?: {
      systemInstruction?: string;
      context?: RetryContext;
    },
  ): Promise<string> {
    const ctx = options?.context ?? {};
    const errors: Array<{ model: string; attempt: number; error: string }> = [];

    for (const model of MODEL_CASCADE) {
      for (let attempt = 0; attempt < MAX_RETRIES_PER_MODEL; attempt++) {
        try {
          log('info', `Generating content`, {
            model,
            attempt: attempt + 1,
            maxAttempts: MAX_RETRIES_PER_MODEL,
            trajectoryId: ctx.trajectoryId,
            traceId: ctx.traceId,
            operation: ctx.operationLabel,
          });

          const response: GenerateContentResponse = await this.sdk.models.generateContent({
            model,
            contents: prompt,
            config: options?.systemInstruction
              ? { systemInstruction: options.systemInstruction }
              : undefined,
          });

          const text = response.text ?? '';

          if (model !== MODEL_CASCADE[0]) {
            log('warn', `Succeeded on fallback model`, {
              preferredModel: MODEL_CASCADE[0],
              actualModel: model,
              trajectoryId: ctx.trajectoryId,
              traceId: ctx.traceId,
            });
          }

          return text;
        } catch (rawErr) {
          const err = rawErr as GeminiApiError;

          if (!isRetryableError(err)) {
            // Non-retryable error — propagate immediately.
            log('error', `Non-retryable Gemini API error`, {
              model,
              attempt: attempt + 1,
              errorMessage: err.message,
              status: err.status,
              code: err.code,
              trajectoryId: ctx.trajectoryId,
              traceId: ctx.traceId,
            });
            throw err;
          }

          errors.push({ model, attempt: attempt + 1, error: err.message });

          // Decide how long to wait
          const serverDelay = extractRetryDelayMs(err);
          const computedDelay = serverDelay ?? backoffDelay(attempt);

          const isLastAttemptForModel = attempt === MAX_RETRIES_PER_MODEL - 1;

          log('warn', isLastAttemptForModel
            ? `All retries exhausted for model — falling back`
            : `Retryable error — backing off`, {
            model,
            attempt: attempt + 1,
            delayMs: computedDelay,
            delaySource: serverDelay ? 'RetryInfo' : 'exponential-backoff',
            errorMessage: err.message,
            status: err.status,
            code: err.code,
            trajectoryId: ctx.trajectoryId,
            traceId: ctx.traceId,
            nextModel: isLastAttemptForModel
              ? MODEL_CASCADE[MODEL_CASCADE.indexOf(model) + 1] ?? '(none)'
              : model,
          });

          if (!isLastAttemptForModel) {
            await sleep(computedDelay);
          }
          // If last attempt for this model, fall through to next model in cascade
        }
      }
    }

    // All models and retries exhausted
    const summary = errors
      .map((e) => `  ${e.model} attempt ${e.attempt}: ${e.error}`)
      .join('\n');

    const exhaustedError = new Error(
      `Gemini API: all models and retries exhausted.\n${summary}`,
    );
    log('error', 'All models and retries exhausted', {
      trajectoryId: ctx.trajectoryId,
      traceId: ctx.traceId,
      errors,
    });
    throw exhaustedError;
  }

  // ── Convenience: structured / JSON generation ─────────────────────────────

  /**
   * Generate content and parse the result as JSON.
   * Wraps `generateText` with the same retry/fallback behaviour.
   */
  async generateJSON<T = unknown>(
    prompt: string,
    options?: {
      systemInstruction?: string;
      context?: RetryContext;
    },
  ): Promise<T> {
    const text = await this.generateText(prompt, {
      ...options,
      systemInstruction:
        (options?.systemInstruction ? options.systemInstruction + '\n\n' : '') +
        'Respond ONLY with valid JSON. No markdown fences, no commentary.',
    });
    // Strip markdown fences if model still wraps them
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    try {
      return JSON.parse(cleaned) as T;
    } catch {
      throw new Error(`Failed to parse Gemini response as JSON:\n${text.slice(0, 500)}`);
    }
  }
}

// ─── Singleton export ────────────────────────────────────────────────────────

/** Lazily initialised singleton — safe to import at module scope. */
let _instance: ResilientGeminiClient | undefined;

export function getGeminiClient(): ResilientGeminiClient {
  if (!_instance) {
    _instance = new ResilientGeminiClient();
  }
  return _instance;
}

/** Shorthand: import { gemini } from './geminiClient.ts' */
export const gemini = {
  get generateText() {
    return getGeminiClient().generateText.bind(getGeminiClient());
  },
  get generateJSON() {
    return getGeminiClient().generateJSON.bind(getGeminiClient());
  },
};

export { MODEL_CASCADE, MAX_RETRIES_PER_MODEL, type RetryContext };

