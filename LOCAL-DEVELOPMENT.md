# Local development profiles

From `sso-worker/`, run `npm run dev:stack` to start the six-worker local
stack. It selects `embedding-worker/wrangler.local.toml`, which has local KV
and native local rate limiting and deliberately has no Workers AI binding.
Startup therefore does not need a Cloudflare remote proxy session.

Text/image provider requests still require network connectivity and provider
credentials when invoked. This profile does not emulate AI. Document embedding
currently uses Workers AI conversion for all supported document types and returns
an explicit 503 when that binding is absent; no provider work is dispatched.

For document conversion, restore connectivity to Cloudflare and run
`npm run dev:stack:online` from `sso-worker/`. That command uses the original
embedding configuration and requires a working Cloudflare login/remote session.
Do not run both stacks simultaneously on the same ports. This change does not
repair external network routing or alter production configuration.

Standalone local embedding development:

```powershell
npx wrangler dev --config wrangler.local.toml
```

Verified locally: multi-worker startup, connected email/payment bindings,
HTTP 200 from the local explorer and SSO inspector, embedding TypeScript check,
and the no-provider-call document-unavailability test. No paid model requests,
emails or payment transactions were invoked. The verification process was stopped.

Wrangler's scheduled-worker warning is informational; cron handlers are not
automatically invoked locally. No manual cron invocation was needed for this fix.
