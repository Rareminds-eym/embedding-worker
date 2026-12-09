import { callDocProvider, GEMINI_MODEL_ID, GEMINI_DIMENSIONS } from '../providers';
import { ValidationError } from '../types';
import type { Env } from '../types';
import { checkRateLimit } from '../utils/ratelimit';

export function validateTextBatch(input: unknown): string[] {
  if (!Array.isArray(input) || input.length<1 || input.length>20 || input.some(value=>typeof value!=='string' || !value.trim() || value.length>6000)) throw new ValidationError('Provide 1–20 nonempty text chunks, each at most 6000 characters.','INVALID_INPUT');
  return input as string[];
}
/** Separate RPC contract: unlike embedText(array), returns one document vector per string. */
export async function embedTextsCore(input: unknown, env: Env) {
  const chunks=validateTextBatch(input);
  if (!env.OPENROUTER_API_KEY) throw new Error('Embedding provider is not configured');
  await checkRateLimit('rpc-course-batch','doc',env);
  const result=await callDocProvider(chunks,env.OPENROUTER_API_KEY,'rpc-course-batch',env.ALLOWED_ORIGINS);
  if (result.embeddings.length!==chunks.length || result.embeddings.some((item,index)=>item.index!==index || item.embedding.length!==GEMINI_DIMENSIONS || !item.embedding.every(Number.isFinite))) throw new Error('Invalid embedding batch response');
  return {embeddings:result.embeddings.map(item=>({...item,dimensions:item.embedding.length})),model:GEMINI_MODEL_ID,dimensions:GEMINI_DIMENSIONS};
}
