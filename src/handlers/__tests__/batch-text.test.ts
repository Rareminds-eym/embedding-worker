/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateTextBatch, embedTextsCore } from '../batch-text';
import type { Env } from '../../types';

test('batch validation rejects empty, mixed and oversized inputs',()=>{
  for(const input of [[],[''],['valid',2],Array(21).fill('text'),['x'.repeat(6001)]]) assert.throws(()=>validateTextBatch(input));
  assert.deepEqual(validateTextBatch(['first','second']),['first','second']);
});
test('batch RPC creates independent document vectors, preserving input order',async()=>{
  const original=globalThis.fetch;
  const inputs:string[][]=[];
  globalThis.fetch=async(_url,init)=>{
    const body=JSON.parse(String(init?.body));inputs.push(body.input);
    assert.equal(body.input_type,'search_document');assert.equal(body.dimensions,1536);
    return new Response(JSON.stringify({object:'list',model:'google/gemini-embedding-2-preview',data:body.input.map((_text:string,index:number)=>({index,embedding:Array(1536).fill(index+1)}))}));
  };
  try{
    const result=await embedTextsCore(['first','second'],{OPENROUTER_API_KEY:'test-only',ALLOWED_ORIGINS:'https://test.example',RATE_LIMITER:{limit:async()=>({success:true})}} as unknown as Env);
    assert.deepEqual(inputs,[['first','second']]);assert.equal(result.embeddings.length,2);assert.equal(result.embeddings[1].embedding[0],2);
  }finally{globalThis.fetch=original;}
});
