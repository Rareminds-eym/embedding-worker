/// <reference types="@cloudflare/workers-types" />

import { ProviderError, RateLimitError } from './types';
import {
  RETRY_DELAY_MS,
  MAX_RETRIES,
  DOC_BATCH_SIZE,
  MAX_DOC_BATCH_CONCURRENCY,
  PROVIDER_TOTAL_DEADLINE_MS,
  PROVIDER_MIN_TIMEOUT_MS,
  PROVIDER_DEFAULT_RETRY_MS,
} from './constants';

const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
const OPENROUTER_MODEL = 'google/gemini-embedding-2-preview';
// Google-native response names identify the same requested preview model.
// Do not include the stable Embedding 2 or Embedding 001: equal dimensions
// alone do not establish a compatible vector space.
const EMBEDDING_RESPONSE_MODELS = new Set([
  OPENROUTER_MODEL,
  'gemini-embedding-2-preview',
  'models/gemini-embedding-2-preview',
]);
export const OPENROUTER_TIMEOUT_MS = 30_000;
const OPENROUTER_OUTPUT_DIM = 1536;
const PROVIDER_ERROR_PREVIEW = 200;

/**
 * AI Gateway routing for OpenRouter traffic (same model, Cloudflare
 * observability/rate-limiting in front). Native gateway OpenRouter provider:
 * `{gateway}/openrouter` + upstream path. The `/v1` prefix below mirrors the
 * documented `/openrouter/v1/chat/completions` shape; if the probe 404s,
 * drop it to `embeddings` (docs show both forms).
 */
const GATEWAY_OPENROUTER_PATH = 'openrouter/v1/embeddings';

export interface GatewayConfig {
  accountId: string;
  gatewayId: string;
  /** Optional Cloudflare API token (cf-aig-authorization) when the gateway requires authentication. */
  cfToken?: string;
}

/** Build the gateway-routed OpenRouter embeddings URL. Null = call direct. */
export function buildProviderUrl(gateway: GatewayConfig | undefined): string {
  if (!gateway || !gateway.accountId || !gateway.gatewayId) return `${OPENROUTER_API_BASE}/embeddings`;
  return `https://gateway.ai.cloudflare.com/v1/${gateway.accountId}/${gateway.gatewayId}/${GATEWAY_OPENROUTER_PATH}`;
}

export function gatewayFromEnv(env: { AI_GATEWAY_ACCOUNT_ID?: string; AI_GATEWAY_ID?: string; CF_AIG_TOKEN?: string }): GatewayConfig | undefined {
  if (!env.AI_GATEWAY_ACCOUNT_ID || !env.AI_GATEWAY_ID) return undefined;
  const config: GatewayConfig = { accountId: env.AI_GATEWAY_ACCOUNT_ID, gatewayId: env.AI_GATEWAY_ID };
  if (env.CF_AIG_TOKEN) config.cfToken = env.CF_AIG_TOKEN;
  return config;
}

export const GEMINI_MODEL_ID = OPENROUTER_MODEL;
export const GEMINI_DIMENSIONS = OPENROUTER_OUTPUT_DIM;

export const GEMINI_TASK_TYPES = [
  'RETRIEVAL_DOCUMENT',
  'RETRIEVAL_QUERY',
  'SEMANTIC_SIMILARITY',
  'CLASSIFICATION',
  'CLUSTERING',
  'QUESTION_ANSWERING',
  'FACT_VERIFICATION',
  'CODE_RETRIEVAL_QUERY',
] as const;

export type GeminiTaskType = typeof GEMINI_TASK_TYPES[number];

export const GEMINI_DEFAULT_TASK_TYPE: GeminiTaskType = 'RETRIEVAL_DOCUMENT';

export interface TextProviderResponse {
  embedding: number[];
  model: string;
}

export interface DocProviderResponse {
  embeddings: { index: number; embedding: number[] }[];
}

interface OpenRouterEmbeddingItem {
  object: 'embedding';
  index: number;
  embedding: number[];
}

interface OpenRouterEmbeddingsResponse {
  object: 'list';
  data: OpenRouterEmbeddingItem[];
  model: string;
}

function isOpenRouterEmbeddingsResponse(json: unknown): json is OpenRouterEmbeddingsResponse {
  if (!json || typeof json !== 'object') return false;
  const j = json as Record<string, unknown>;
  if (j.object !== 'list' || !Array.isArray(j.data)) return false;
  return j.data.every(item => {
    if (!item || typeof item !== 'object') return false;
    const i = item as Record<string, unknown>;
    return Array.isArray(i.embedding) && i.embedding.length > 0;
  });
}

function mapTaskTypeToInputType(taskType?: string): string | undefined {
  if (!taskType) return undefined;
  if (taskType === 'RETRIEVAL_QUERY' || taskType === 'CODE_RETRIEVAL_QUERY') {
    return 'search_query';
  }
  if (taskType === 'RETRIEVAL_DOCUMENT') {
    return 'search_document';
  }
  return undefined;
}

interface RetryContext {
  endpoint: string;
  callerId: string;
}

/** Optional caller budget for admitted query work; does not change legacy callers. */
export interface EmbeddingRequestPolicy { deadlineMs: number; maxAttempts: 1 }

async function callWithRetry<T>(
  url: string,
  headers: Headers,
  body: object,
  validate: (json: unknown) => T,
  ctx: RetryContext,
  policy?: EmbeddingRequestPolicy,
): Promise<T> {
  if (policy && (!Number.isFinite(policy.deadlineMs) || policy.maxAttempts !== 1)) throw new ProviderError('Invalid embedding request policy',400);
  const deadline = Math.min(Date.now() + PROVIDER_TOTAL_DEADLINE_MS,policy?.deadlineMs ?? Infinity);
  const maxAttempts=policy?.maxAttempts ?? MAX_RETRIES+1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new ProviderError(`${ctx.endpoint} timeout (deadline exceeded)`, 502);
    }
    if (remainingMs < PROVIDER_MIN_TIMEOUT_MS) {
      throw new ProviderError(`${ctx.endpoint} timeout (${remainingMs}ms remaining)`, 502);
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: new Headers(headers),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(PROVIDER_MIN_TIMEOUT_MS, Math.min(OPENROUTER_TIMEOUT_MS, remainingMs))),
      });
    } catch (err) {
      console.error(JSON.stringify({ event: 'provider.request_failed', endpoint: ctx.endpoint, caller_id: ctx.callerId, attempt: attempt + 1, error: err instanceof Error ? err.message : String(err) }));
      if (attempt + 1 < maxAttempts) {
        const delay = Math.min(RETRY_DELAY_MS * Math.pow(2, attempt), 30_000);
        if (Date.now() + delay > deadline) throw new ProviderError(`${ctx.endpoint} timeout after ${attempt + 1} attempts`, 502);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw new ProviderError(`${ctx.endpoint} unreachable: ${err instanceof Error ? err.message : String(err)}`, 502);
    }

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfter(res.headers.get('Retry-After'));
      if (attempt + 1 < maxAttempts) {
        const retryMs = retryAfterSeconds ? retryAfterSeconds * 1000 : PROVIDER_DEFAULT_RETRY_MS;
        if (Date.now() + retryMs > deadline) throw new RateLimitError('Rate limit exceeded. Please wait before retrying.', retryAfterSeconds);
        await new Promise(r => setTimeout(r, retryMs));
        continue;
      }
      console.error(JSON.stringify({ event: 'provider.rate_limit', endpoint: ctx.endpoint, caller_id: ctx.callerId }));
      throw new RateLimitError(
        retryAfterSeconds ? `Rate limit exceeded. Retry after ${retryAfterSeconds}s.` : 'Rate limit exceeded. Please wait before retrying.',
        retryAfterSeconds,
      );
    }

    if (res.status >= 500 && attempt + 1 < maxAttempts) {
      const delay = Math.min(RETRY_DELAY_MS * Math.pow(2, attempt), 30_000);
      if (Date.now() + delay > deadline) throw new ProviderError(`${ctx.endpoint} error (${res.status})`, res.status);
      await new Promise(r => setTimeout(r, delay));
      continue;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(JSON.stringify({ event: 'provider.error', endpoint: ctx.endpoint, status: res.status, caller_id: ctx.callerId, response_preview: body.slice(0, PROVIDER_ERROR_PREVIEW) }));
      throw new ProviderError(`${ctx.endpoint} error (${res.status})`, res.status);
    }

    try {
      const json = await res.json();
      return validate(json);
    } catch (err) {
      if (err instanceof ProviderError || err instanceof RateLimitError) throw err;
      if (err instanceof SyntaxError || err instanceof TypeError) {
        throw new ProviderError(`${ctx.endpoint} returned invalid JSON`, 502);
      }
      console.error(JSON.stringify({ event: 'provider.invalid_response', endpoint: ctx.endpoint, caller_id: ctx.callerId, error: err instanceof Error ? err.message : String(err) }));
      throw new ProviderError(`${ctx.endpoint} returned an invalid response`, 502);
    }
  }

  throw new ProviderError(`${ctx.endpoint} unreachable`, 502);
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0 && seconds <= 3600) return seconds;
  const retryAt = Date.parse(header);
  if (!Number.isNaN(retryAt)) {
    const delta = Math.ceil((retryAt - Date.now()) / 1000);
    return (delta > 0 && delta <= 3600) ? delta : undefined;
  }
  return undefined;
}

async function callOpenRouterEmbeddings(
  input: string | string[] | Record<string, unknown>[],
  apiKey: string,
  callerId: string,
  endpointLabel: string,
  allowedOrigins: string,
  taskType?: string,
  gateway?: GatewayConfig,
  policy?: EmbeddingRequestPolicy,
): Promise<{ embeddings: number[][]; model: string }> {
  const inputType = mapTaskTypeToInputType(taskType);
  const body: Record<string, unknown> = {
    model: OPENROUTER_MODEL,
    input,
    dimensions: OPENROUTER_OUTPUT_DIM,
  };
  if (inputType) {
    body.input_type = inputType;
  }

  const referer = allowedOrigins.split(',')[0]?.trim();
  if (!referer) {
    throw new ProviderError('allowedOrigins configuration is required for HTTP-Referer header', 500);
  }
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
    'HTTP-Referer': referer,
    'X-Title': 'SkillPassport Embedding Service',
  });
  // Gateway authentication (only when the gateway requires it): Cloudflare
  // API token with AI Gateway rights. Absent = unauthenticated gateway mode.
  if (gateway?.cfToken) {
    headers.set('cf-aig-authorization', `Bearer ${gateway.cfToken}`);
  }

  return callWithRetry(
    buildProviderUrl(gateway),
    headers,
    body,
    (json) => {
      if (!isOpenRouterEmbeddingsResponse(json)) {
        throw new ProviderError(`${endpointLabel} returned invalid response`, 502);
      }
      if (!EMBEDDING_RESPONSE_MODELS.has(json.model)) {
        console.error(JSON.stringify({ event: 'provider.embedding_model_mismatch', endpoint: endpointLabel,
          expected_model: OPENROUTER_MODEL,
          actual_model: typeof json.model === 'string' ? json.model.slice(0, 160) : null }));
        throw new ProviderError(`${endpointLabel} returned an incompatible embedding model`, 502);
      }
      const sortedData = [...json.data].sort((a, b) => a.index - b.index);
      // A text batch has one result per input; multimodal arrays represent one input.
      const expectedCount = Array.isArray(input) && input.every(item => typeof item === 'string') ? input.length : 1;
      if (sortedData.length !== expectedCount || sortedData.some((item, index) =>
        item.index !== index || item.embedding.length !== OPENROUTER_OUTPUT_DIM ||
        !item.embedding.every(value => typeof value === 'number' && Number.isFinite(value)) ||
        !item.embedding.some(value => value !== 0))) {
        throw new ProviderError(`${endpointLabel} returned invalid embedding vectors`, 502);
      }
      return { embeddings: sortedData.map(item => item.embedding), model: OPENROUTER_MODEL };
    },
    { endpoint: endpointLabel, callerId },
    policy,
  );
}

export async function callTextProvider(
  input: string,
  apiKey: string,
  callerId: string,
  allowedOrigins: string,
  taskType: string = GEMINI_DEFAULT_TASK_TYPE,
  gateway?: GatewayConfig,
  policy?: EmbeddingRequestPolicy,
): Promise<TextProviderResponse> {
  const { embeddings, model } = await callOpenRouterEmbeddings(input, apiKey, callerId, 'text', allowedOrigins, taskType, gateway,policy);
  if (embeddings.length === 0) throw new ProviderError('text: no embedding returned', 502);
  return { embedding: embeddings[0], model };
}

export async function callImageProvider(
  image: { mime_type: string; data: string },
  apiKey: string,
  callerId: string,
  allowedOrigins: string,
  gateway?: GatewayConfig,
): Promise<number[]> {
  const { embeddings } = await callOpenRouterEmbeddings(
    [
      {
        type: 'image_url',
        image_url: {
          url: `data:${image.mime_type};base64,${image.data}`,
        },
      },
    ],
    apiKey,
    callerId,
    'image',
    allowedOrigins,
    undefined,
    gateway,
  );
  if (embeddings.length === 0) throw new ProviderError('image: no embedding returned', 502);
  return embeddings[0];
}

export async function callDocProvider(
  chunks: string[],
  apiKey: string,
  callerId: string,
  allowedOrigins: string,
  gateway?: GatewayConfig,
): Promise<DocProviderResponse> {
  const result: DocProviderResponse = {
    embeddings: Array.from({ length: chunks.length }, (_, i) => ({ index: i, embedding: [] as number[] })),
  };

  const batchStarts: number[] = [];
  for (let i = 0; i < chunks.length; i += DOC_BATCH_SIZE) batchStarts.push(i);

  for (let offset = 0; offset < batchStarts.length; offset += MAX_DOC_BATCH_CONCURRENCY) {
    await Promise.all(batchStarts.slice(offset, offset + MAX_DOC_BATCH_CONCURRENCY).map(async (i) => {
      const batch = chunks.slice(i, i + DOC_BATCH_SIZE);
      const { embeddings } = await callOpenRouterEmbeddings(batch, apiKey, callerId, `batch[${i}-${i + batch.length - 1}]`, allowedOrigins, GEMINI_DEFAULT_TASK_TYPE, gateway);
      embeddings.forEach((embedding, j) => { result.embeddings[i + j] = { index: i + j, embedding }; });
    }));
  }

  if (result.embeddings.length === 0) {
    throw new ProviderError('doc: no embeddings returned', 502);
  }

  return result;
}
