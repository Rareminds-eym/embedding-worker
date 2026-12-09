/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { embedDocCore } from '../doc';
import { WorkerError, type Env } from '../../types';

test('local document conversion fails explicitly without dispatching a provider request', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('Unexpected provider request'); };
  try {
    const env = {
      OPENROUTER_API_KEY: 'test-only',
      RATE_LIMITER: { limit: async () => ({ success: true }) },
    } as unknown as Env;
    await assert.rejects(
      embedDocCore({ mimeType: 'application/pdf', data: btoa('%PDF-test') }, undefined, env, 'test'),
      (error: unknown) => error instanceof WorkerError && error.status === 503
        && error.message.includes('online development profile')
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
