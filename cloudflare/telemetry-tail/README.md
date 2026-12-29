# Blasto Cloudflare telemetry

`blasto-cf-telemetry-tail` collects failed and slow Worker invocations from live tails and a five-minute [GraphQL Analytics poll](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/). Blasto filters, redacts and fingerprints samples before sending them to Core unified intake. Errors can also signal configured Core circuit breakers.

Equal failures become one event with a count. Each isolate sends one request at a time, at least a second apart. On a retry it waits for the longer of exponential backoff and Core's `Retry-After`, then adds jitter. Local backoff is capped at one minute. Nothing is stored, so samples that still wait are lost when Cloudflare ends the isolate. Deploy Core before this Worker, because an older Core counts each group once.

A batch defaults to 25 events and can be configured for up to 26. The sender limits each upload to 64 KiB of JSON to leave room for Core's intake planning in Blasto.

## Configuration

| Purpose | Variables | Worker secrets |
| --- | --- | --- |
| Core delivery | `CORE_API_URL` | `CORE_INTAKE_TOKEN` |
| Analytics | `CLOUDFLARE_ACCOUNT_ID`, optional comma-separated `TELEMETRY_SCRIPTS` | `CLOUDFLARE_ANALYTICS_TOKEN` |
| Optional manual poll | | `POLL_AUTH_TOKEN` |
| Optional limits | `SLOW_WALL_MS`, `SLOW_CPU_MS`, `MAX_BATCH_SIZE`, `MAX_EVENTS_PER_FLUSH` | |

Use the HTTPS Core address and a Core bearer authorized for intake and breaker signals. Use a separate Analytics read token. Keep the slow thresholds aligned with Core intake settings. See the [telemetry contract](../../spec/telemetry-tail.blastospec) for defaults and limits.

## Attach a producer

In each producer's Wrangler configuration, append this consumer to [`tail_consumers`](https://developers.cloudflare.com/workers/observability/logs/tail-workers/). Preserve existing entries. Leave the consumer itself unattached.

```json
{ "tail_consumers": [{ "service": "blasto-cf-telemetry-tail" }] }
```

The cron trigger runs independently. For HTTP access, bind a route or service since workers.dev is disabled. `GET /health` checks liveness. `POST /poll` requires the dedicated manual poll bearer and runs one window.

## Local checks

Use Node 22 in this directory. After Blasto source changes, set `BLASTO_BIN` to the language compiler and run `npm run test:blasto` and `npm run build:blasto` with the Rust WASI target installed. Keep the generated Wasm and checksums together.

```sh
npm ci --ignore-scripts
node scripts/build-blasto.mjs --check
npm run check
npm test
npx wrangler deploy --dry-run
```

[Report bugs or request features](https://github.com/blastoinc/bugs).
