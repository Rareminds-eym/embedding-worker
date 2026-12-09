/// <reference types="@cloudflare/workers-types" />

export interface Env {
  EMBEDDING_KV: KVNamespace;
  /** Single shared API key for all authorized HTTP callers. */
  EMBEDDING_API_KEY: string;
  OPENROUTER_API_KEY: string;
  ALLOWED_ORIGINS: string;
  ENVIRONMENT: string;
  /** Available in the online profile; absent from local-only startup. */
  AI?: Ai;
  /** AI Gateway ID routing OpenRouter traffic (observability/rate limits). */
  AI_GATEWAY_ID?: string;
  /** Cloudflare API token for gateway auth (cf-aig-authorization). Omit when gateway auth is off. */
  CF_AIG_TOKEN?: string;
  /** Cloudflare account ID owning the gateway. */
  AI_GATEWAY_ACCOUNT_ID?: string;
  RATE_LIMITER?: { limit: (options: { key: string }) => Promise<{ success: boolean }> };
}

export interface RequestContext {
  /** Synthetic caller id for rate-limit bucketing and log correlation. */
  callerId: string;
  requestId: string;
  startTime: number;
}

export interface EmbeddingItem {
  index: number;
  embedding: number[];
  dimensions: number;
}

export class AuthError extends Error {
  constructor(message: string, public code: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export class ValidationError extends Error {
  constructor(message: string, public code: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class ProviderError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = 'ProviderError';
  }
}

export class RateLimitError extends Error {
  constructor(message: string, public retryAfterSeconds?: number) {
    super(message);
    this.name = 'RateLimitError';
  }
}

export class WorkerError extends Error {
  constructor(message: string, public code: string, public status: number = 500) {
    super(message);
    this.name = 'WorkerError';
  }
}
